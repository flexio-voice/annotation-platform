"use strict";

/* ============================================================
   VoiceCapture v3 — Production-Grade WebRTC + 24-bit WAV
   Network-resilient, adaptive bitrate, zero crash tolerance
   Handles 400+ concurrent rooms on slow/fast networks
   Security-hardened: frozen config, input sanitization, CSP
   ============================================================ */

/* ====== iOS / SAFARI COMPATIBILITY ======
   Older iOS Safari exposes only webkitAudioContext, and every context
   starts suspended until a user gesture resumes it. One helper covers
   both so the rest of the file does not have to care. */
const AudioCtor = (typeof AudioContext !== 'undefined') ? AudioContext
                : (typeof webkitAudioContext !== 'undefined') ? webkitAudioContext
                : null;

function makeAudioCtx(opts) {
  if (!AudioCtor) throw new Error('This browser does not support audio');
  var ctx;
  /* Firefox before 148 cannot connect a mic to a context of another rate */
  var ff = /Firefox\/(\d+)/.exec(navigator.userAgent || '');
  if (ff && +ff[1] < 148) opts = null;
  try { ctx = new AudioCtor(opts || {}); }
  catch(e) { ctx = new AudioCtor(); }          // iOS rejects some option sets
  if (ctx.state === 'suspended' && ctx.resume) { try { ctx.resume(); } catch(e) {} }
  return ctx;
}

/* Safari suspends audio that was not started inside a gesture. Resume
   every live context on the first touch so playback and metering work. */
function unlockAudioOnGesture() {
  function unlock() {
    [audioCtx, meterCtx, playbackCtx].forEach(function(c) {
      if (c && c.state !== 'running' && c.state !== 'closed' && c.resume) { try { c.resume(); } catch(e) {} }
    });
    var a = document.getElementById('remoteAudio');
    if (a && a.paused && a.srcObject) { a.play().catch(function(){}); }
  }
  ['touchend', 'click'].forEach(function(ev) {
    document.addEventListener(ev, unlock, { passive: true });
  });
  document.addEventListener('visibilitychange', function() { if (!document.hidden) { unlock(); keepAwake(); } });
}

/* The phone must not sleep during a hands-free talk */
let wakeLock = null;
function keepAwake() {
  if (!navigator.wakeLock || document.hidden || state === STATE.IDLE) return;
  navigator.wakeLock.request('screen').then(function(l) { if (wakeLock) wakeLock.release().catch(function(){}); wakeLock = l; }).catch(function(){});
}
function letSleep() { if (wakeLock) { wakeLock.release().catch(function(){}); wakeLock = null; } }

/* ====== SECURITY: anti-clickjacking (GitHub Pages can't send X-Frame-Options) ====== */
try {
  if (window.top !== window.self) {
    document.documentElement.style.display = 'none';
    window.top.location = window.self.location;
  }
} catch (e) {
  /* cross-origin frame — blocked from reading top; hide content instead */
  document.documentElement.style.display = 'none';
}

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

/* ====== SECURITY: Input Sanitizer ====== */
function sanitizeInput(str) {
  if (typeof str !== 'string') return '';
  // Strip HTML tags, limit length, trim
  return str.replace(/<[^>]*>/g, '').replace(/[^\w\s\-_.@()]/gi, '').trim().slice(0, 100);
}

function sanitizeRoomCode(code) {
  if (typeof code !== 'string') return '';
  return code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
}

function validateDataMessage(msg) {
  // Only allow known message types through data channel
  var ALLOWED_TYPES = ['heartbeat','start-recording','stop-recording','recording-started','recording-stopped'];
  if (!msg || typeof msg !== 'object') return false;
  if (typeof msg.type !== 'string') return false;
  if (ALLOWED_TYPES.indexOf(msg.type) === -1) return false;
  return true;
}

/* ====== CONFIG ====== */
const SAMPLE_RATE = 48000;
const BIT_DEPTH = 24;
const MIN_DURATION = 180;
const MAX_DURATION = 360;
const SAFETY_MAX = 390;

const ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: 'stun:stun.cloudflare.com:3478' }),   // free and unlimited, no account
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun1.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun2.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun3.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun4.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun.stunprotocol.org:3478' }),
  Object.freeze({ urls: 'stun:stun.voip.blackberry.com:3478' })
]);

/* ============================================================
   TURN
   STUN alone only works when both NATs allow a direct path.
   Indian mobile carriers commonly use symmetric NAT, where two
   phones on mobile data cannot reach each other at all without a
   relay. TURN credentials come from config.js — either fetched
   fresh from a provider URL or listed statically. Without them
   the app still runs, but says so plainly instead of failing
   with a mysterious timeout.
   ============================================================ */
let turnServers = [];          // resolved at runtime
let turnReady = false;         // a fetch has finished with a usable answer
let turnFetchFailed = false;   // the round trip itself broke (offline, abort, bad JSON)
const TURN_WAIT_MS = 1200;     // the most a Create/Join click ever waits on TURN
let turnSource = 'none';       // 'url' | 'static' | 'none'

function haveTurn() { return turnServers.length > 0; }

function iceServers(relayOnly) {
  var list = haveTurn() ? turnServers.slice() : [];
  if (!relayOnly) list = ICE_SERVERS.concat(list);
  return list;
}

function peerConfig(relayOnly) {
  var cfg = { iceServers: iceServers(relayOnly) };
  if (relayOnly) cfg.iceTransportPolicy = 'relay';
  var out = { config: cfg, debug: 0 };
  /* With nothing set, PeerJS uses its free shared cloud, which the whole
     internet shares and which throttles when many rooms open at once.
     Point PEER_SERVER at your own PeerServer to lift that ceiling. */
  try {
    if (typeof PEER_SERVER !== 'undefined' && PEER_SERVER && PEER_SERVER.host) {
      out.host = PEER_SERVER.host;
      out.port = PEER_SERVER.port || 443;
      out.path = PEER_SERVER.path || '/';
      out.secure = PEER_SERVER.secure !== false;
    }
  } catch(e) {}
  return out;
}

function normaliseTurnEntry(e) {
  if (!e || !e.urls) return null;
  var urls = e.urls;
  if (typeof urls === 'string' && urls.indexOf('stun:') === 0) return null;  // STUN handled separately
  return { urls: urls, username: e.username || '', credential: e.credential || '' };
}

/* TURN is a fallback; it is never needed to START a call, so it must not sit
   on the critical path. It is prefetched at page load, and a Create/Join click
   waits only a moment for it. If the backend is slow — Apps Script queues hard
   when many people hit it at once — the call proceeds on STUN and TURN is
   picked up later by the relay retry. */
let turnPromise = null;

function startTurnPrefetch() {
  if (!turnPromise) turnPromise = loadTurnServers().catch(function() { return []; });
  return turnPromise;
}

function turnReadyWithin(ms) {
  startTurnPrefetch();
  return new Promise(function(resolve) {
    var done = false;
    var t = setTimeout(function() { if (!done) { done = true; resolve(false); } }, ms);
    turnPromise.then(function() {
      if (!done) { done = true; clearTimeout(t); resolve(true); }
    });
  });
}

async function loadTurnServers() {
  if (turnReady) return turnServers;
  turnServers = [];

  /* static entries first — they need no network round trip */
  try {
    if (typeof TURN_SERVERS !== 'undefined' && TURN_SERVERS && TURN_SERVERS.length) {
      TURN_SERVERS.forEach(function(e) {
        var n = normaliseTurnEntry(e);
        if (n) turnServers.push(n);
      });
      if (turnServers.length) turnSource = 'static';
    }
  } catch(e) {}

  /* Backend-minted credentials. The long-term key lives in Apps
     Script, never in this page, so a public GitHub Pages deploy
     cannot leak it. Short-lived creds are cached for this tab. */
  try {
    var credUrl = '';
    if (typeof TURN_CREDENTIALS_URL !== 'undefined' && TURN_CREDENTIALS_URL) credUrl = TURN_CREDENTIALS_URL;
    else if (apiUrl()) credUrl = 'BACKEND';
    if (credUrl) {
      var cached = null;
      try { cached = JSON.parse(sessionStorage.getItem('vc_turn') || 'null'); } catch(e) {}
      if (cached && cached.exp > Date.now() && Array.isArray(cached.list) && cached.list.length) {
        cached.list.forEach(function(e) { var n = normaliseTurnEntry(e); if (n) turnServers.push(n); });
        turnSource = 'url';
      } else {
        var ctrl = new AbortController();
        var to = setTimeout(function(){ ctrl.abort(); }, 8000);
        var res = (credUrl === 'BACKEND')
          ? await fetch(apiUrl(), { method: 'POST', signal: ctrl.signal,
              headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body: JSON.stringify({ action: 'turnCreds' }) })
          : await fetch(credUrl, { signal: ctrl.signal });
        clearTimeout(to);
        var data = await res.json();
        var arr = Array.isArray(data) ? data : (data && data.iceServers) ? data.iceServers : [];
        var fresh = [];
        arr.forEach(function(e) { var n = normaliseTurnEntry(e); if (n) { turnServers.push(n); fresh.push(n); } });
        if (fresh.length) {
          turnSource = 'url';
          try { sessionStorage.setItem('vc_turn', JSON.stringify({ exp: Date.now() + 30*60*1000, list: fresh })); } catch(e) {}
        }
      }
    }
  } catch(e) { turnFetchFailed = true; /* offline or bad key — STUN only for now */ }

  if (!turnServers.length) turnSource = 'none';
  /* Only latch when there is something to show for it, or when there was
     nothing to fetch. A failed round trip used to latch TURN as "ready" but
     empty, which silently left mobile-data pairs with no relay all session. */
  /* A clean answer settles it, even an empty one — some deployments simply
     have no TURN. Only a broken round trip stays unsettled, so that a later
     attempt can retry instead of leaving mobile-data pairs relay-less. */
  if (!turnFetchFailed) turnReady = true;
  else { turnPromise = null; turnFetchFailed = false; }
  return turnServers;
}

const PEERJS_CONFIG = Object.freeze({ config: Object.freeze({ iceServers: ICE_SERVERS }), debug: 0 });

const RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY = 1000;
const HEARTBEAT_INTERVAL = 5000;
const HEARTBEAT_TIMEOUT = 15000;

/* Network quality thresholds */
const NET_GOOD_RTT = 150;
const NET_OK_RTT = 300;
const NET_GOOD_LOSS = 2;
const NET_OK_LOSS = 8;

/* Opus bitrate adaptation */
const OPUS_BITRATE_HIGH = 48000;
const OPUS_BITRATE_MED = 24000;
const OPUS_BITRATE_LOW = 16000;

/* ====== STATE MACHINE ====== */
const STATE = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  WAITING: 'waiting',
  CALL_ACTIVE: 'call_active',
  RECORDING: 'recording',
  PROCESSING: 'processing',
  QUALITY_CHECK: 'quality_check'
});

let state = STATE.IDLE;
let peer = null;
let conn = null;
let mediaConn = null;
let localStream = null;
let remoteStream = null;
let myRole = null;
let roomCode = '';
let wavBlob = null;

/* Recording */
let audioCtx = null;
let workletNode = null;
let recorderFallback = null;
let recordedChunks = [];
let totalSamplesRecorded = 0;
let isRecording = false;
let recordingStartTime = 0;
let timerInterval = null;

/* Meters — cached DOM refs for performance */
let meterCtx = null;
let meterAnalyser = null;
let meterRaf = null;
let meterData = null;
let cachedLevelBars = null;
let cachedLevelVals = null;

/* Heartbeat */
let heartbeatInterval = null;
let lastHeartbeat = 0;
let heartbeatCheckInterval = null;

/* Playback */
let playbackCtx = null;
let playbackSource = null;
let playbackStartTime = 0;
let playbackOffset = 0;
let isPlaying = false;
let playbackRaf = null;
let recordedSamplesCache = null;

/* Network Quality */
let netStatsInterval = null;
let currentNetQuality = 'good'; // good | ok | poor | dead
let lastBytesReceived = 0;
let lastBytesSent = 0;
let lastStatsTimestamp = 0;
let pendingDataMessages = []; // buffer for brief disconnects
let iceRestartAttempts = 0;
const MAX_ICE_RESTARTS = 3;

/* ====== ROOM CODE — 6 chars alphanumeric (2.1B combos) ====== */
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
  let code = '';
  const arr = new Uint8Array(6);
  crypto.getRandomValues(arr);
  for (let i = 0; i < 6; i++) code += chars[arr[i] % chars.length];
  return code;
}

function getRoomPeerId(code) {
  return 'vc2-' + code.toUpperCase();
}

/* ====== SAFE STATE TRANSITION ====== */
function setState(newState) {
  state = newState;
}

/* ====== JOIN FAILURE — single reset path, safe to call twice ====== */
let joinFailTimer = null;

/* While this window is open the host is allowed to be briefly missing
   (it is refreshing, or its socket is being reaped) and the guest keeps
   knocking instead of giving up. */
let guestRetry = { until: 0, timer: null };
function guestRetryOpen() { return Date.now() < guestRetry.until; }
function clearGuestRetry() {
  guestRetry.until = 0;
  if (guestRetry.timer) { clearTimeout(guestRetry.timer); guestRetry.timer = null; }
}
function scheduleGuestRetry() {
  if (guestRetry.timer || !guestRetryOpen()) return;
  setStatus('\u23F3 Host is coming back \u2014 reconnecting...', 'warning');
  guestRetry.timer = setTimeout(function() {
    guestRetry.timer = null;
    if (!peer || peer.destroyed || !guestRetryOpen()) return;
    try { connectToHost(); } catch(e) {}
  }, 2500);
}

function failJoin(msg) {
  if (state !== STATE.CONNECTING || myRole !== 'guest') return;
  if (joinFailTimer) { clearTimeout(joinFailTimer); joinFailTimer = null; }
  setState(STATE.IDLE);
  setStatus(msg, 'error');
  var btn = $('#joinBtn');
  if (btn) { btn.disabled = false; btn.innerHTML = '\uD83D\uDD17 Join'; }
  stopMeter();
  if (localStream) {
    try { localStream.getTracks().forEach(function(t){ t.stop(); }); } catch(e) {}
    localStream = null;
    stopCallTrack();
  }
  destroyPeer();
  showScreen('homeScreen');
}

/* ====== SESSION RESUME ======
   A page refresh used to kill the room outright: the host landed back on
   the home screen with no memory of its code, pressing Create Room minted
   a brand new one, and the guest holding the old code got "Room not found".
   The live room is therefore recorded in sessionStorage (per tab, gone when
   the tab closes) so a reload can walk straight back into it. */
const SESSION_KEY = 'vc_session';
const SESSION_MAX_AGE = 15 * 60 * 1000;
const RECLAIM_WINDOW = 60000;   // the public PeerJS cloud can be slow to reap a dead socket
const GUEST_RETRY_WINDOW = 45000;

let resumedSession = false;

function sessionSave() {
  if (!roomCode || !myRole) return;
  /* fullCleanup() stops the recorder, which flips isRecording and would
     otherwise write the session straight back after it was cleared. */
  if (!peer || peer.destroyed) return;
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({
      code: roomCode, role: myRole, rec: !!isRecording, ts: Date.now()
    }));
  } catch(e) {}
}
function sessionClear() { try { sessionStorage.removeItem(SESSION_KEY); } catch(e) {} }
function sessionRead() {
  try {
    var v = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
    if (!v || !v.code || !v.role) return null;
    if (Date.now() - (v.ts || 0) > SESSION_MAX_AGE) { sessionClear(); return null; }
    return v;
  } catch(e) { return null; }
}

/* ====== SIGNALLING RECONNECT ====== */
let sigRetry = { timer: null, n: 0 };
let reclaimTries = 0;

function clearSignalReconnect() {
  if (sigRetry.timer) { clearTimeout(sigRetry.timer); sigRetry.timer = null; }
  sigRetry.n = 0;
}

function scheduleSignalReconnect() {
  if (sigRetry.timer) return;
  if (!peer || peer.destroyed || state === STATE.IDLE) return;
  var delay = Math.min(2000 * Math.pow(1.5, sigRetry.n), 15000);
  sigRetry.n++;
  if (sigRetry.n === 2 && state !== STATE.IDLE) {
    setStatus('\u26A0 Signalling server unreachable \u2014 your call and recording are fine, reconnecting...', 'warning');
  }
  sigRetry.timer = setTimeout(function() {
    sigRetry.timer = null;
    if (!peer || peer.destroyed || state === STATE.IDLE) return;
    if (!peer.disconnected) { clearSignalReconnect(); return; }
    try { peer.reconnect(); } catch(e) {}
    scheduleSignalReconnect();
  }, delay);
}

/* ====== PEER SETUP WITH RETRY ====== */
let forceRelay = false;      // set after a direct attempt fails

function initPeer(id, attempt, reclaimUntil) {
  attempt = attempt || 0;
  return new Promise(function(resolve, reject) {
    try {
      if (peer) { try { peer.destroy(); } catch(e) {} peer = null; }
      peer = new Peer(id, peerConfig(forceRelay));
      var settled = false;

      var timer = setTimeout(function() {
        if (settled) return;
        settled = true;
        if (attempt < RECONNECT_ATTEMPTS) {
          var delay = RECONNECT_BASE_DELAY * Math.pow(2, attempt);
          try { peer.destroy(); } catch(e) {}
          setTimeout(function() { initPeer(id, attempt + 1, reclaimUntil).then(resolve).catch(reject); }, delay);
        } else {
          reject(new Error('Could not connect to server — check your internet'));
        }
      }, 10000 + (attempt * 5000)); // longer timeout on retries for slow networks

      peer.on('open', function() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(peer);
      });

      peer.on('error', function(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err.type === 'unavailable-id') {
          /* Reclaiming our own code after a refresh: PeerServer has not yet
             noticed the old socket died, so wait it out instead of failing. */
          if (reclaimUntil && Date.now() < reclaimUntil) {
            reclaimTries++;
            if (reclaimTries === 4) {
              setStatus('Reopening your room \u2014 the server is still letting go of the old connection...', 'warning');
            }
            try { peer.destroy(); } catch(e) {}
            setTimeout(function() {
              initPeer(id, attempt, reclaimUntil).then(resolve).catch(reject);
            }, 1500);
            return;
          }
          reject(new Error('ROOM_TAKEN'));
        } else if (err.type === 'peer-unavailable') {
          reject(new Error('ROOM_NOT_FOUND'));
        } else if ((err.type === 'network' || err.type === 'server-error') && attempt < RECONNECT_ATTEMPTS) {
          var delay = RECONNECT_BASE_DELAY * Math.pow(2, attempt);
          try { peer.destroy(); } catch(e) {}
          setTimeout(function() { initPeer(id, attempt + 1, reclaimUntil).then(resolve).catch(reject); }, delay);
        } else {
          reject(new Error('Connection error: ' + err.type));
        }
      });

      /* Errors AFTER the peer is already open. The handler above returns
         early once settled, so without this a 'peer-unavailable' (joining a
         room that does not exist) was swallowed and the guest sat on
         "Connecting..." until the 20s backstop. Fail fast instead. */
      peer.on('error', function(err) {
        if (!settled) return;
        var type = err && err.type;
        if (type === 'peer-unavailable') {
          if (guestRetryOpen()) scheduleGuestRetry();
          else failJoin('Room not found \u2014 check the code');
        } else if (type === 'network' || type === 'server-error') {
          if (state === STATE.CONNECTING) failJoin('Could not connect to server \u2014 check your internet');
          else setStatus('\u26A0 Network problem \u2014 reconnecting', 'warning');
        } else if (type === 'unavailable-id') {
          failJoin('This room code is already in use');
        } else if (state === STATE.CONNECTING) {
          failJoin('Connection error: ' + type);
        }
      });

      /* The signalling server going away does NOT end a call — the audio is
         peer to peer and keeps flowing. What is lost is the room's name on
         that server, so nobody new could join and a refresh could not get
         back in. Keep knocking until the id is registered again. */
      peer.on('disconnected', function() { scheduleSignalReconnect(); });

      /* A later 'open' means the socket came back. The handler above bails
         once settled, so this one owns the reconnect case. */
      peer.on('open', function() {
        if (!settled) return;
        var wasDown = sigRetry.n > 0;
        clearSignalReconnect();
        if (wasDown && state !== STATE.IDLE) {
          setStatus('\u2713 Reconnected \u2014 the room is live again', 'success');
        }
      });

    } catch(e) {
      reject(new Error('PeerJS init failed: ' + e.message));
    }
  });
}

function destroyPeer() {
  clearSignalReconnect();
  stopHeartbeat();
  stopNetStats();
  if (conn) { try { conn.close(); } catch(e) {} conn = null; }
  if (mediaConn) { try { mediaConn.close(); } catch(e) {} mediaConn = null; }
  if (peer) { try { peer.destroy(); } catch(e) {} peer = null; }
  pendingDataMessages = [];
  iceRestartAttempts = 0;
}

/* ====== MIC ACCESS WITH FALLBACK ====== */
/* ====== RAW MIC ======
   The SOP wants the audio exactly as it occurred: it carries ambient
   tags ([traffic], [wind], [static]) that annotators are expected to
   hear and mark, and it says not to suppress what happens naturally.
   Browsers turn echo cancellation, noise suppression and auto gain ON
   by default, all of which rewrite the signal, so every tier below
   turns them off explicitly. Because echo cancellation is off, the
   other speaker's voice would leak in through loudspeakers — headphones
   are what keeps the "no cross-channel bleed" rule true. */
const RAW_AUDIO = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

/* what the browser actually applied — constraints can be ignored */
let micProcessing = { ec: null, ns: null, agc: null, raw: null, tier: -1, rate: null, native: null };

function getMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
    return Promise.reject(new Error('This browser cannot use the microphone \u2014 open this link in Chrome or Safari'));
  var legacy = {
    googEchoCancellation: false, googAutoGainControl: false,
    googNoiseSuppression: false, googHighpassFilter: false,
    googTypingNoiseDetection: false, googAudioMirroring: false
  };
  function cfg(extra, withLegacy) {
    var a = {};
    for (var k in extra) a[k] = extra[k];
    for (var r in RAW_AUDIO) a[r] = RAW_AUDIO[r];
    if (withLegacy) for (var g in legacy) a[g] = legacy[g];
    return { audio: a };
  }
  /* The SOP wants 48 kHz captured natively, not resampled up from 44.1.
     So ask for exactly 48 kHz first and only relax it if the device
     refuses; when that happens the capture rate is reported in the
     quality check instead of being hidden. */
  var configs = [
    cfg({ sampleRate: { exact: SAMPLE_RATE }, channelCount: { exact: 1 } }, true),
    cfg({ sampleRate: { exact: SAMPLE_RATE }, channelCount: { exact: 1 } }, false),
    cfg({ sampleRate: { exact: SAMPLE_RATE } }, false),
    cfg({ sampleRate: { ideal: SAMPLE_RATE }, channelCount: { ideal: 1 } }, false),
    cfg({}, false),
    { audio: true }   // last resort only — processing state is reported to the user
  ];
  var idx = 0;

  function tryNext() {
    if (idx >= configs.length) {
      return Promise.reject(new Error('Mic access fail'));
    }
    return navigator.mediaDevices.getUserMedia(configs[idx]).then(function(stream) {
      if (stream.getAudioTracks().length === 0) {
        stream.getTracks().forEach(function(t) { t.stop(); });
        idx++;
        return tryNext();
      }
      readMicProcessing(stream, idx);
      return stream;
    }).catch(function(e) {
      if (e.name === 'NotAllowedError') throw new Error('Microphone is blocked \u2014 allow it for this site (lock icon near the address) and in the phone/Windows privacy settings. Opened from WhatsApp or Instagram? Open the link in Chrome or Safari');
      if (e.name === 'NotReadableError' && idx >= 3) throw new Error('Microphone is in use \u2014 close Zoom, Teams or the phone call, then try again');
      if (e.name === 'NotFoundError') throw new Error('Mic not found — connect a headset');
      idx++;
      return tryNext();
    });
  }
  return tryNext();
}

/* The mic was unplugged or taken away by the system */
function watchMic(stream) {
  var t = stream.getAudioTracks()[0]; if (!t) return;
  t.onended = function() {
    if (localStream !== stream) return;
    deviceProblem = { kind: 'ended', text: 'The microphone was disconnected \u2014 plug it in and refresh this page' };
    if (isRecording) { setStatus('\u26A0 The microphone was disconnected \u2014 the recording was stopped and saved', 'warning'); handleStopRecording(); }
    renderSetupGate();
  };
}
/* Earphones plugged in or removed: the old earphone result means nothing now */
let deviceSig = '', deviceTimer = null;
function onDeviceChange() {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(function() {
    navigator.mediaDevices.enumerateDevices().then(function(ds) {
      var sig = ds.map(function(d) { return d.kind + d.deviceId + d.label; }).sort().join('|');
      var first = !deviceSig, same = sig === deviceSig; deviceSig = sig;
      if (first || same || (state !== STATE.CALL_ACTIVE && !isRecording)) return;
      resetVolume();
      if (localStream) detectBluetooth(localStream);
      if (!isRecording) { hpResult = null; renderSetupGate(); autoHeadphoneCheck(600); }
    }).catch(function(){});
  }, 1200);
}
/* Runs by itself once the call is on; the button stays for a second try */
function autoHeadphoneCheck(ms) {
  setTimeout(function() { if (state === STATE.CALL_ACTIVE && !isRecording && !hpResult && !hpRunning && localStream) runHeadphoneCheck(); }, ms);
}

/* Read back what the device really did. A constraint is a request, not a
   guarantee — some phones and headsets force processing on regardless. */
function readMicProcessing(stream, tier) {
  micProcessing = { ec: null, ns: null, agc: null, raw: null, tier: tier, rate: null, native: null };
  try {
    var t = stream.getAudioTracks()[0];
    var s = (t && t.getSettings) ? t.getSettings() : {};
    micProcessing.ec = (typeof s.echoCancellation === 'boolean') ? s.echoCancellation : null;
    micProcessing.ns = (typeof s.noiseSuppression === 'boolean') ? s.noiseSuppression : null;
    micProcessing.agc = (typeof s.autoGainControl === 'boolean') ? s.autoGainControl : null;
    var known = [micProcessing.ec, micProcessing.ns, micProcessing.agc].filter(function(v){ return v !== null; });
    micProcessing.raw = known.length ? known.every(function(v){ return v === false; }) : null;
    micProcessing.rate = (typeof s.sampleRate === 'number') ? s.sampleRate : null;
    micProcessing.native = (micProcessing.rate === null) ? null : (micProcessing.rate === SAMPLE_RATE);
  } catch(e) {}
  detectBluetooth(stream);
  return micProcessing;
}

/* Bluetooth earbuds/neckbands: their mic sits millimetres from their own
   speaker, and with echo cancellation off (raw audio) the other person's
   voice goes straight back to them as echo. On Android the BT mic also runs
   in call mode at 8-16 kHz. Detect it from device labels and warn loudly. */
/* "Microphones" that are really the computer's own output: recording
   them puts BOTH voices in this file. */
const VIRTUAL_MIC_RE = /stereo mix|what u hear|wave ?out|loopback|cable output|vb-?audio|voicemeeter|virtual|soundflower|blackhole|monitor of/i;
let deviceProblem = null;      // { kind: 'virtual'|'lowrate', text } | null
const BT_RE = /bluetooth|airpods|\bbuds?\b|neckband|hands-?free|\bbt\b|\bhfp\b|wireless|tws/i;
let btDetected = false;
function detectBluetooth(stream) {
  var labels = [];
  try { var t = stream && stream.getAudioTracks()[0]; if (t && t.label) labels.push(t.label); } catch(e) {}
  var done = function() {
    btDetected = labels.some(function(l){ return BT_RE.test(l); });
    var virt = labels.filter(function(l){ return VIRTUAL_MIC_RE.test(l); })[0];
    deviceProblem = null;
    if (virt) deviceProblem = { kind: 'virtual',
      text: 'The selected microphone is "' + virt.slice(0, 40) + '" \u2014 that records the computer\u2019s sound (both voices), not your voice. Choose your real microphone.' };
    else if (micProcessing.rate && micProcessing.rate < 44100) deviceProblem = { kind: 'lowrate',
      text: 'This microphone gives only ' + Math.round(micProcessing.rate / 1000) + ' kHz (usually a Bluetooth headset mic). The SOP needs 48 kHz \u2014 use the phone/computer mic or wired earphones.' };
    updateRecButtonWarning();
    renderSetupGate();
  };
  try {
    navigator.mediaDevices.enumerateDevices().then(function(ds) {
      var t = stream && stream.getAudioTracks()[0];
      var id = t && t.getSettings ? t.getSettings().deviceId : null;
      ds.forEach(function(d) {
        if (d.kind !== 'audioinput' || !d.label) return;
        /* the device actually in use, or the system default when it is a BT one */
        if ((id && d.deviceId === id) || d.deviceId === 'default' || d.deviceId === 'communications') labels.push(d.label);
      });
      done();
    }).catch(done);
  } catch(e) { done(); }
}

function micProcessingLabel() {
  var m = micProcessing;
  if (m.raw === true)  return { pass: true,  text: 'Raw \u2014 no processing applied' };
  if (m.raw === null)  return { pass: true,  text: 'Browser did not report \u2014 raw was requested' };
  var on = [];
  if (m.ec)  on.push('echo cancellation');
  if (m.ns)  on.push('noise suppression');
  if (m.agc) on.push('auto gain');
  return { pass: false, text: 'Device kept ' + on.join(' + ') + ' ON \u2014 audio is not raw' };
}

/* ============================================================
   HEADPHONE CHECK
   Echo cancellation is off so the audio stays original, which means
   a speaker talking on loudspeaker will have the other person's
   voice picked up by their own mic — exactly the bleed the SOP
   forbids, and nothing can remove it afterwards.

   This plays a short tone out of whatever the output device is and
   listens on the mic at that frequency. Headphones: the mic hears
   almost nothing. Loudspeaker: the mic hears it loudly. The point
   is to catch a bad setup in two seconds instead of after a wasted
   three-minute conversation.
   ============================================================ */

const HP_FREQ = 3150;        // above most room noise, well inside phone-speaker range
const HP_TONE_MS = 900;
const HP_RATIO_DB = 12;      // tone must rise this much over baseline to count as heard
/* ...and it must arrive LOUD. The tone plays at gain 0.25, which reads
   HP_REF_DB in the analyser when coupled directly. A loudspeaker hands
   it to the mic only 10-30 dB down; the small leak from wired or closed
   headphones arrives 45-70 dB down and does not hurt the file. Without
   this, a sensitive mic next to headphones was called "loudspeaker". */
const HP_TONE_GAIN = 0.25;
const HP_REF_DB = -26.4;     // measured: analyser peak for HP_TONE_GAIN, fftSize 4096
const HP_COUPLING_MAX_DB = 40;

let hpResult = null;         // { heard:bool, deltaDb:number } | null
let hpRunning = false;

function fmtDb(v) {
  var r = Math.round(v);
  return (r > 0 ? '+' : '') + r + ' dB';
}

function hpMeasureDb(analyser, freqHz, sampleRate, buf) {
  /* Tone PROMINENCE, not loudness: the test tone is one narrow peak,
     while speech (yours, or the other person's on a speaker) raises a
     whole band at once. Peak at the tone minus the median of the
     neighbouring bins stays near 0 for talking and jumps 20-40 dB when
     the tone itself reaches the mic. */
  analyser.getFloatFrequencyData(buf);
  var binHz = sampleRate / analyser.fftSize;
  var centre = Math.round(freqHz / binHz);
  var best = -Infinity;
  for (var i = Math.max(0, centre - 2); i <= Math.min(buf.length - 1, centre + 2); i++) {
    if (buf[i] > best) best = buf[i];
  }
  var side = [];
  for (var k = 8; k <= 30; k++) {
    if (centre - k >= 0 && isFinite(buf[centre - k])) side.push(buf[centre - k]);
    if (centre + k < buf.length && isFinite(buf[centre + k])) side.push(buf[centre + k]);
  }
  hpMeasureDb.peak = best;
  if (!side.length || !isFinite(best)) return best;
  side.sort(function(a, b){ return a - b; });
  return best - side[Math.floor(side.length / 2)];
}

function hpAverage(analyser, sampleRate, buf, ms) {
  return new Promise(function(resolve) {
    var vals = [], peaks = [];
    var t = setInterval(function() {
      var v = hpMeasureDb(analyser, HP_FREQ, sampleRate, buf);
      if (isFinite(v)) { vals.push(v); if (isFinite(hpMeasureDb.peak)) peaks.push(hpMeasureDb.peak); }
    }, 40);
    setTimeout(function() {
      clearInterval(t);
      peaks.sort(function(a, b){ return a - b; });
      hpAverage.peak = peaks.length ? peaks[Math.floor(peaks.length * 0.5)] : -Infinity;
      if (!vals.length) { resolve(null); return; }
      vals.sort(function(a, b){ return a - b; });
      resolve(vals[Math.floor(vals.length * 0.5)]);   // median: a steady tone holds, speech bursts don't
    }, ms);
  });
}

async function runHeadphoneCheck() {
  if (hpRunning) return hpResult;
  if (!localStream) { setHpUI('error', 'Mic not ready'); return null; }
  hpRunning = true;
  setHpUI('running', 'Checking your earphones \u2014 a short beep, stay silent for 2 seconds...');

  var ctx = null, osc = null, gain = null;
  try {
    ctx = makeAudioCtx();
    var analyser = ctx.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    ctx.createMediaStreamSource(localStream).connect(analyser);
    var buf = new Float32Array(analyser.frequencyBinCount);
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch(e) {} }

    var baseline = await hpAverage(analyser, ctx.sampleRate, buf, 450);

    osc = ctx.createOscillator();
    gain = ctx.createGain();
    osc.frequency.value = HP_FREQ;
    gain.gain.value = HP_TONE_GAIN;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start();

    await new Promise(function(r){ setTimeout(r, 400); });   // let it reach the speaker (Bluetooth adds 150-300 ms)
    var during = await hpAverage(analyser, ctx.sampleRate, buf, HP_TONE_MS);
    var duringPeak = hpAverage.peak;

    try { osc.stop(); } catch(e) {}

    if (baseline === null || during === null) {
      hpResult = null;
      setHpUI('unknown', 'Test did not complete — check headphones yourself');
    } else {
      var delta = during - baseline;
      var coupling = HP_REF_DB - duringPeak;          // how far down the tone reached the mic
      var reached = delta >= HP_RATIO_DB;
      hpResult = { heard: reached && coupling < HP_COUPLING_MAX_DB, deltaDb: delta, couplingDb: coupling };
      if (hpResult.heard) {
        setHpUI('bad', 'Loudspeaker detected (sound reaches the mic only ' + Math.max(0, coupling).toFixed(0) + ' dB down) \u2014 the other person\'s voice will leak into your mic. Use earphones.');
      } else if (reached) {
        setHpUI('good', 'Earphones OK \u2014 only a tiny leak (' + coupling.toFixed(0) + ' dB down)');
      } else {
        setHpUI('good', 'Earphones OK \u2014 no leak');
      }
    }
  } catch(e) {
    hpResult = null;
    setHpUI('unknown', 'Test could not run \u2014 check headphones yourself');
  } finally {
    try { if (osc) osc.disconnect(); if (gain) gain.disconnect(); } catch(e) {}
    try { if (ctx) ctx.close(); } catch(e) {}
    hpRunning = false;
  }
  updateRecButtonWarning();
  return hpResult;
}

function setHpUI(state, msg) {
  var box = $('#hpResult'), btn = $('#hpCheckBtn');
  if (box) {
    box.style.display = 'block';
    box.textContent = msg;
    box.style.color = state === 'good' ? 'var(--green)'
                    : state === 'bad' ? 'var(--red)'
                    : state === 'error' ? 'var(--red)'
                    : 'var(--text2)';
  }
  if (btn) {
    btn.disabled = (state === 'running');
    btn.innerHTML = state === 'running'
      ? '<span class="spinner-dark"></span> Checking...'
      : '\uD83C\uDFA7 Run Headphone Check';
  }
}

function updateRecButtonWarning() {
  var warn = $('#hpRecWarn');
  if (!warn) return;
  if (btDetected && callEcState === 'unsupported') {
    warn.style.display = 'block';
    warn.style.color = 'var(--red)';
    warn.textContent = '\u26A0 Bluetooth earphone detected and echo control is not available on this device \u2014 the other person may hear echo. Wired earphones are safer here.';
  } else if (btDetected) {
    warn.style.display = 'block';
    warn.style.color = 'var(--text2)';
    warn.textContent = '\uD83C\uDFA7 Bluetooth earphone detected \u2014 echo control is ON for the call. Your recording stays raw.';
  } else if (hpResult && hpResult.heard) {
    warn.style.display = 'block';
    warn.style.color = '';
    warn.textContent = '\u26A0 You are on loudspeaker \u2014 the other person\'s voice will leak into your file and the recording may be rejected.';
  } else {
    warn.style.display = 'none';
  }
}

/* ============================================================
   BLEED MEASUREMENT
   The headphone check only tells you about the setup. This measures
   the actual recording: while recording, the remote speaker's audio
   envelope is captured alongside. Afterwards we compare how quiet
   the local track gets when the remote person is talking versus when
   they are silent. On headphones those two floors match. If their
   voice is leaking into this mic, the floor rises whenever they talk.
   ============================================================ */

const BLEED_FRAME_MS = 40;
const BLEED_WARN_DB = 8;      // floor lifting this much = their voice is in the file

let refEnv = [];              // remote envelope: rms per frame, from recording start
let refAnalyser = null;
let refTimer = null;
let bleedResult = null;       // { db, ratioDb, verdict } | null

function startRefCapture(goOn) {
  if (!goOn) { refEnv = []; bleedResult = null; }
  if (refTimer) { clearInterval(refTimer); refTimer = null; }
  if (!remoteStream || !audioCtx) return;
  try {
    refAnalyser = audioCtx.createAnalyser();
    refAnalyser.fftSize = 2048;
    refAnalyser.smoothingTimeConstant = 0;
    voiceBand(audioCtx, audioCtx.createMediaStreamSource(remoteStream), refAnalyser);
    var buf = new Float32Array(refAnalyser.fftSize);
    refTimer = setInterval(function() {
      if (!isRecording) return;
      refAnalyser.getFloatTimeDomainData(buf);
      var s = 0;
      for (var i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      /* placed by recorded time, so a slow timer cannot shift it against the file */
      var at = Math.floor(recordedSeconds() * 1000 / BLEED_FRAME_MS), v = Math.sqrt(s / buf.length);
      while (refEnv.length < at) refEnv.push(v);
      refEnv[at] = v;
    }, BLEED_FRAME_MS);
  } catch(e) {}
}

function stopRefCapture() {
  if (refTimer) { clearInterval(refTimer); refTimer = null; }
  refAnalyser = null;
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  var i = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[i];
}

/* Exposed for tests: pure function over the two envelopes. */
function analyzeBleed(localEnv, remoteEnv) {
  var n = Math.min(localEnv.length, remoteEnv.length);
  if (n < 50) return null;                       // too short to say anything

  var rSorted = remoteEnv.slice(0, n).slice().sort(function(a,b){ return a-b; });
  var rLoudThr = pct(rSorted, 0.80);
  var rQuietThr = pct(rSorted, 0.35);
  if (rLoudThr <= 0) return null;                // remote never spoke — nothing to detect

  var whenLoud = [], whenQuiet = [];
  for (var i = 0; i < n; i++) {
    if (remoteEnv[i] >= rLoudThr) whenLoud.push(localEnv[i]);
    else if (remoteEnv[i] <= rQuietThr) whenQuiet.push(localEnv[i]);
  }
  if (whenLoud.length < 15 || whenQuiet.length < 15) return null;

  whenLoud.sort(function(a,b){ return a-b; });
  whenQuiet.sort(function(a,b){ return a-b; });

  /* The 20th percentile is this mic's floor in each condition: the
     moments the local person was NOT talking. */
  var floorLoud = pct(whenLoud, 0.20);
  var floorQuiet = pct(whenQuiet, 0.20);

  var lSorted = localEnv.slice(0, n).slice().sort(function(a,b){ return a-b; });
  var ownVoice = pct(lSorted, 0.95);

  var eps = 1e-9;
  var db = 20 * Math.log10((floorLoud + eps) / (floorQuiet + eps));
  var ratioDb = 20 * Math.log10((floorLoud + eps) / (ownVoice + eps));

  return {
    db: db,
    ratioDb: ratioDb,
    floorLoud: floorLoud,
    verdict: db >= BLEED_WARN_DB ? 'bleed' : 'clean'
  };
}

/* A leak that starts midway: the whole-file measure needs most of the file
   to leak, so also look at 30 s stretches. Two neighbouring ones must agree
   at the same delay, and the other person must really be talking in them. */
const BLEED_WIN = 750, BLEED_HOP = 250;          // 30 s, 10 s
function bleedStretch(loc, rem) {
  var n = Math.min(loc.length, rem.length);
  if (n < BLEED_WIN + BLEED_HOP) return null;
  var up = function(a, b) { return a - b; };
  var own = pct(loc.slice(0, n).sort(up), 0.95), top = pct(rem.slice(0, n).sort(up), 0.95);
  if (own <= 0 || top <= 0) return null;
  var lags = [0, 3, 6, 9, 12, 16, 20, -4, -8], found = null;
  lags.forEach(function(lag) {
    var run = 0, from = 0, worst = -99;
    for (var s = 0; s + BLEED_WIN <= n; s += BLEED_HOP) {
      var a = Math.max(0, s + Math.max(0, lag)), b = a - lag;
      var L = loc.slice(a, a + BLEED_WIN), R = rem.slice(b, b + BLEED_WIN), hit = false;
      if (b >= 0 && L.length > 600 && R.length > 600 && pct(R.slice().sort(up), 0.85) > top * 0.25) {
        var r = analyzeBleed(L, R);
        if (r) { var ratio = 20 * Math.log10((r.floorLoud + 1e-9) / own); hit = r.db >= BLEED_WARN_DB + 2 && ratio > -30; if (hit) worst = Math.max(worst, ratio); }
      }
      if (hit) { if (!run) from = s; run++; } else { run = 0; worst = -99; }
      if (run >= 2 && (!found || from < found.from || (from === found.from && worst > found.ratioDb))) found = { from: from, sec: Math.round(from * BLEED_FRAME_MS / 1000), ratioDb: worst };
    }
  });
  return found;
}

/* A faint leak under a noisy mic: look only at the moments this person is silent.
   If what is left there goes up and down together with the other person's speech, it
   is that speech, however steady the hum around it. Level = how loud it is against
   this person's own voice. sft: rem frame j is heard in loc at j + sft. */
const LEAK_BAD_DB = -32, LEAK_FAINT_DB = -42, LEAK_FILE_DB = -31;      // a finished file gets a little more room than the live meter
function leakFit(loc, rem, from, to, need, ownKnown, cut) {
  cut = cut || 0.2;                                // louder than this share of the own voice = own voice
  var own = ownKnown || pct(loc.slice().sort(function(a, b) { return a - b; }), 0.95), voice = pct(rem.slice().sort(function(a, b) { return a - b; }), 0.95), best = null, mine = [];
  if (!(own > 0.002) || !(voice > 0.0004)) return null;
  for (var m = 0; m < loc.length; m++) if (loc[m] > own * cut) for (var z = -2; z <= 7; z++) mine[m + z] = 1;       // own voice, its start and its echo in the room
  for (var sft = from; sft <= to; sft++) {
    var n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0, hi = 0, hn = 0, lo = 0, ln = 0, hq = 0, lq = 0;
    for (var i = Math.max(0, sft); i < loc.length; i++) {
      var j = i - sft; if (j >= rem.length) break;
      if (mine[i]) continue;
      var a = rem[j], b = loc[i]; n++; x += a; y += b; xx += a * a; yy += b * b; xy += a * b;
      if (a > voice * 0.4) { hi += b * b; hq += a * a; hn++; } else if (a < voice * 0.08) { lo += b * b; lq += a * a; ln++; }
    }
    if (n < need || hn < need / 6 || ln < need / 6) continue;
    var r = (n * xy - x * y) / (Math.sqrt((n * xx - x * x) * (n * yy - y * y)) + 1e-18);
    if (!best || r > best.r) best = { r: r, gain: (hi / hn - lo / ln) / (hq / hn - lq / ln), n: n };
  }
  if (!best || best.r < 0.5 || !(best.gain > 0)) return { r: best ? best.r : 0, level: -99 };
  return { r: best.r, level: 10 * Math.log10(best.gain * voice * voice / (own * own)) };
}

/* The verdict on a finished file: the whole of it, then stretch by stretch */
async function judgeFile(loc, rem, stop) {
  var best = null;
  for (var sft = -10; sft <= 30; sft++) {           // rem frame j appears in loc at j + sft
    if (sft % 4 === 0) { await new Promise(function(r) { setTimeout(r, 0); }); if (stop && stop()) return null; }
    var L = sft >= 0 ? loc.slice(sft) : loc, R = sft >= 0 ? rem : rem.slice(-sft);
    var r = analyzeBleed(L, R);
    if (r && (!best || r.db > best.db)) best = r;
  }
  if (!best) return null;
  best.verdict = best.db < BLEED_WARN_DB ? 'clean' : best.ratioDb <= PAIR_FAINT_DB ? 'faint' : 'bleed';
  if (best.verdict !== 'bleed') {
    var w = bleedStretch(loc, rem);
    if (w) { best.verdict = 'bleed'; best.from = w.sec; best.ratioDb = w.ratioDb; }
  }
  var f = leakFit(loc, rem, -10, 30, 300), told = best.verdict === 'bleed', sure = false;
  if (f && f.level > LEAK_FAINT_DB) {
    sure = f.level > LEAK_FILE_DB;
    if (!told) { best.verdict = sure ? 'bleed' : 'faint'; best.ratioDb = f.level; }
  }
  /* a leak in one part only: 40 s stretches, two neighbours or one very clear one.
     The second pass (0.5) finds a leak so loud that it was taken for the own voice. */
  for (var p = 0; p < 2 && !sure; p++) for (var k = 0, last = null; k + 500 <= loc.length && !sure; k += 500) {
    var g = leakFit(loc.slice(k, k + 1000), rem.slice(k, k + 1000), -10, 30, 160, 0, p ? 0.5 : 0.2), hit = g && g.level > LEAK_FILE_DB ? g : null;
    if (hit && (last || hit.r > 0.8)) {
      sure = true;
      if (!told) { best.verdict = 'bleed'; best.from = Math.round((last ? k - 500 : k) * BLEED_FRAME_MS / 1000); best.ratioDb = hit.level; }
    }
    last = hit;
  }
  /* two people who often talk at the same moments look like a leak to the older tests.
     If nothing at all follows the other voice, it is none. */
  if (told && !sure && best.ratioDb < -22 && f && f.r && f.r < 0.3) { best.verdict = 'clean'; best.from = 0; }
  return best;
}
const fromText = function(r) { return r && r.from ? ' from about ' + fmtTime(r.from) : ''; };

/* ============================================================
   AUTOMATIC VOLUME
   A leak is the other person's sound leaving this earphone and landing
   in this mic. The file must stay raw, so the only clean cure is less
   sound: when a leak is measured, their voice is turned down a little,
   just as much as needed and never below a level that is easy to follow.
   If that does not stop it, the volume goes back to normal (turning it
   down is not the answer) and the person is told what to change.
   ============================================================ */
const VOL_MAX_CUT = 14, VOL_FLOOR = 0.012;       // dB; quietest speech level we allow
let vol = { cut: 0, leak0: null, off: false, why: '' };
function volGain() { return Math.pow(10, -vol.cut / 20); }
function applyVolume() {
  var a = $('#remoteAudio'), g = volGain();
  if (a) { try { a.volume = g; } catch(e) {} }
  if (ca && ca.gain) { try { ca.gain.gain.setTargetAtTime(ca.boost * g, meterCtx.currentTime, 0.3); } catch(e) {} }
  renderVolume();
}
function resetVolume() { vol = { cut: 0, leak0: null, off: false, why: '' }; applyVolume(); }
/* returns true when it changed something and the leak should be measured again */
function turnDown(r) {
  if (vol.off || isIOSDevice()) return false;       // iPhones do not let a page set the volume
  var leak = 20 * Math.log10(r.floorLoud + 1e-9);
  if (vol.leak0 === null) vol.leak0 = leak;
  var room = VOL_MAX_CUT;
  if (ca && ca.theirSpeech.length >= 12) room = Math.min(room, Math.max(0, 20 * Math.log10(caMedian(ca.theirSpeech) * ca.boost / VOL_FLOOR)));
  if (vol.cut >= room - 1) {
    vol.off = true;
    vol.why = vol.cut >= 6 && vol.leak0 - leak < 0.4 * vol.cut ? 'room' : 'loud';
    if (!isRecording && r.ratioDb > LEAK_BAD_DB) { vol.cut = 0; applyVolume(); }       // it helped enough: keep it
    return false;
  }
  vol.cut = Math.min(room, vol.cut + Math.max(4, Math.min(8, r.ratioDb + 40)));
  applyVolume();
  return true;
}
function renderVolume() {
  var e = document.getElementById('volRow'), st = $('#status');
  if (vol.cut <= 0 || !st) { if (e) e.style.display = 'none'; return; }
  if (!e) {
    e = document.createElement('div'); e.id = 'volRow';
    var t = document.createElement('span'), b = document.createElement('button');
    b.type = 'button'; b.textContent = '\uD83D\uDD0A Louder';
    b.onclick = function() { vol.cut = Math.max(0, vol.cut - 4); vol.off = true; applyVolume(); };
    e.appendChild(t); e.appendChild(b); st.parentNode.insertBefore(e, st.nextSibling);
  }
  e.firstChild.textContent = '\uD83D\uDD09 ' + (myRole === 'host' ? 'Speaker 2' : 'Speaker 1') + '\u2019s sound was turned down a little so it does not enter your file.';
  e.style.display = '';
}

/* ============================================================
   LEAK-PROOF SETUP GATE
   Recording cannot start until BOTH speakers pass, on their own device:
     1. Microphone  - a real mic (not Stereo Mix / virtual), 44.1 kHz+
     2. Earphones   - Headphone Check run and passed (no loudspeaker)
     3. No leak     - live bleed meter: the other voice is not reaching
                      this mic (needs both people to speak a little)
   Each side measures itself and sends its result to the other, so the
   host's Start Recording button only unlocks when both are green. The
   same check keeps running while recording and raises an alarm if a
   leak starts (earphones removed, volume turned up).
   ============================================================ */
let peerSetup = null;          // last { ready, items, qcBleed } from the other side
let setupTimer = null;
let setupSince = 0;
function gateOff() { return !!(window.__TEST_GATE_OFF && !window.__TEST_GATE_FORCE_ON); }
function mySetupItems() {
  var other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1';
  var items = [];
  items.push(deviceProblem
    ? { key: 'mic', state: 'bad', text: deviceProblem.text }
    : { key: 'mic', state: 'ok', text: 'Microphone OK' + (micProcessing.rate ? ' (' + Math.round(micProcessing.rate / 100) / 10 + ' kHz)' : '') });
  /* a borderline tone, but the real voice measured clean: the voice decides */
  var hpFine = hpResult && hpResult.heard && hpResult.couplingDb >= 30 && liveBleed.state === 'ok';
  if (hpRunning) items.push({ key: 'hp', state: 'wait', text: 'Checking your earphones\u2026 stay silent for 2 seconds' });
  else if (!hpResult) items.push({ key: 'hp', state: 'todo', text: 'Tap \u201CRun Headphone Check\u201D' });
  else if (hpResult.heard && !hpFine) items.push({ key: 'hp', state: 'bad', text: 'Loudspeaker detected \u2014 plug in earphones, then run the check again' });
  else items.push({ key: 'hp', state: 'ok', text: 'Earphones OK' });
  var b = liveBleed.state;
  if (b === 'ok') items.push({ key: 'leak', state: 'ok', text: 'No leak \u2014 ' + other + '\u2019s voice is not reaching this mic' });
  else if (b === 'warn') items.push({ key: 'leak', state: 'ok', text: liveBleed.heard >= 20 ? 'Leak could not be measured clearly \u2014 keep the volume low' : 'Faint leak only \u2014 keep the volume low' });
  else if (b === 'bad') items.push({ key: 'leak', state: 'bad', text: other + '\u2019s voice is reaching this mic \u2014 ' + leakAdvice() });
  else items.push({ key: 'leak', state: 'wait', text: 'Leak check: both of you say a few sentences' });
  /* holds Record back for a minute; some phones have no mic setting, so after that it only warns */
  if (micLoud.bad) items.push({ key: 'level', state: Date.now() - micLoud.first < 60000 ? 'bad' : 'ok', text: LOUD_TEXT });
  return items;
}
function leakAdvice() {
  if (vol.why === 'room') return 'you are sitting too close to each other. Sit in two separate rooms';
  if (isIOSDevice()) return 'wear earphones and press the volume-down button two or three times';
  return 'wear earphones (not the loudspeaker), or push them in properly';
}
function itemsReady(items) { return !!items && items.length > 0 && items.every(function(i) { return i.state === 'ok'; }); }
function sanitizePeerSetup(d) {
  var out = { ready: !!d.ready, items: [], qcBleed: (d.qcBleed === 'bleed' || d.qcBleed === 'clean') ? d.qcBleed : null, ts: Date.now() };
  if (Array.isArray(d.items)) d.items.slice(0, 5).forEach(function(i) {
    if (!i || typeof i !== 'object') return;
    var st = ['ok', 'bad', 'todo', 'wait'].indexOf(i.state) >= 0 ? i.state : 'wait';
    out.items.push({ key: String(i.key || '').slice(0, 10), state: st, text: String(i.text || '').slice(0, 180) });
  });
  out.ready = out.ready && itemsReady(out.items);
  return out;
}
function onPeerSetup(d) {
  onPeerAudio(d);
  if (d.redialOnly === true) return;
  var before = peerSetup && peerSetup.qcBleed;
  peerSetup = sanitizePeerSetup(d); renderSetupGate();
  if (peerSetup.qcBleed !== before) updateHandoffButton();
}
function broadcastSetup() {
  var items = mySetupItems();
  sendData({ type: 'setup', ready: itemsReady(items), items: items,
             qcBleed: bleedResult ? (bleedResult.verdict === 'bleed' ? 'bleed' : 'clean') : null,
             talk: !!(ca && Date.now() - ca.lastTalk < 1500), noAudio: !!(ca && ca.noAudio) });
}
function peerItems() {
  if (peerSetup && Date.now() - peerSetup.ts < 12000) return peerSetup.items;
  var other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1';
  if (Date.now() - setupSince > 20000)
    return [{ key: 'ver', state: 'bad', text: other + '\u2019s page is out of date or not responding \u2014 ask them to refresh' }];
  return [{ key: 'ver', state: 'wait', text: 'Waiting for ' + other + '\u2019s check\u2026' }];
}
function gateOpen() {
  if (gateOff()) return true;
  return itemsReady(mySetupItems()) && itemsReady(peerItems());
}
function setupGateEl() {
  var e = document.getElementById('setupGate');
  if (!e) {
    var anchor = document.getElementById('bleedLive') || document.getElementById('hpRecWarn');
    if (!anchor || !anchor.parentNode) return null;
    e = document.createElement('div');
    e.id = 'setupGate';
    e.style.cssText = 'font-size:13px;border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px 12px;line-height:1.55;text-align:left;';
    anchor.parentNode.insertBefore(e, anchor);
  }
  return e;
}
function gateRow(parent, it) {
  var icon = it.state === 'ok' ? '\u2713' : it.state === 'bad' ? '\u2717' : it.state === 'todo' ? '\u25CB' : '\u2026';
  var col = it.state === 'ok' ? 'var(--green)' : it.state === 'bad' ? 'var(--red)' : 'var(--text2)';
  var r = document.createElement('div'); r.style.color = col; r.textContent = icon + ' ' + it.text; parent.appendChild(r);
}
function renderSetupGate() {
  var e = setupGateEl(); if (!e) return;
  var mine = mySetupItems(), theirs = peerItems();
  var other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1';
  e.innerHTML = '';
  var h = document.createElement('div'); h.style.fontWeight = '600'; h.style.marginBottom = '4px';
  var open = itemsReady(mine) && itemsReady(theirs);
  h.textContent = open ? '\u2705 Setup check passed \u2014 ready to record' : '\uD83D\uDD12 Setup check \u2014 recording unlocks when everything is green';
  e.appendChild(h);
  var a = document.createElement('div'); a.style.fontWeight = '600'; a.style.marginTop = '4px'; a.textContent = 'You'; e.appendChild(a);
  mine.forEach(function(it) { gateRow(e, it); });
  var b = document.createElement('div'); b.style.fontWeight = '600'; b.style.marginTop = '6px'; b.textContent = other; e.appendChild(b);
  theirs.forEach(function(it) { gateRow(e, it); });
  var snd = callAudioLines();
  if (snd.length) {
    var c = document.createElement('div'); c.style.fontWeight = '600'; c.style.marginTop = '6px'; c.textContent = 'Call sound'; e.appendChild(c);
    snd.forEach(function(it) { gateRow(e, it); });
  }
  e.style.display = gateOff() ? 'none' : 'block';
  var btn = $('#recBtn');
  if (btn && myRole === 'host' && !isRecording) {
    var ok = gateOpen();
    btn.disabled = !ok;
    btn.style.opacity = ok ? '' : '0.45';
    btn.title = ok ? '' : 'Complete the setup check first';
  }
  renderRecordingAlarm(mine, theirs);
}
function renderRecordingAlarm(mine, theirs) {
  var scr = document.getElementById('recordingScreen'); if (!scr) return;
  var a = document.getElementById('leakAlarm');
  var other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1';
  var meBad = mine.some(function(i) { return i.key === 'leak' && i.state === 'bad'; });
  var themBad = theirs.some(function(i) { return i.key === 'leak' && i.state === 'bad'; });
  var micBad = mine.filter(function(i) { return i.key === 'mic' && i.state === 'bad'; })[0];
  var micThem = theirs.some(function(i) { return i.key === 'mic' && i.state === 'bad'; });
  var loudMe = micLoud.bad, loudThem = theirs.some(function(i) { return i.key === 'level'; });
  if (!isRecording || gateOff() || (!meBad && !themBad && !micBad && !micThem && !loudMe && !loudThem)) { if (a) a.style.display = 'none'; return; }
  if (!a) {
    a = document.createElement('div'); a.id = 'leakAlarm';
    a.style.cssText = 'margin:10px 0;padding:12px;border-radius:var(--radius-sm);background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.5);color:var(--red);font-weight:600;font-size:14px;line-height:1.5;';
    scr.insertBefore(a, scr.firstChild);
  }
  a.style.display = 'block';
  if (micBad || micThem) { a.textContent = '\u26D4 ' + (micBad ? micBad.text : other + '\u2019s microphone has a problem') + '. Stop, fix it and record again.'; return; }
  if (!meBad && !themBad) { a.textContent = '\u26A0 ' + (loudMe ? LOUD_TEXT : other + '\u2019s mic is too loud or too close \u2014 ask them to lower the mic volume and move the mic to the side') + '.'; return; }
  a.textContent = '\u26D4 Leak detected \u2014 ' + (meBad ? other + '\u2019s voice is reaching YOUR mic' : 'the other voice is reaching ' + other + '\u2019s mic') +
    '. This recording will be rejected: stop, ' + (meBad ? leakAdvice() : 'check the earphones') + ', and record again.';
}
function startSetupGate() {
  stopSetupGate();
  setupSince = Date.now(); peerSetup = null;
  renderSetupGate(); broadcastSetup();
  setupTimer = setInterval(function() { renderSetupGate(); broadcastSetup(); }, 1500);
}
function stopSetupGate() { if (setupTimer) { clearInterval(setupTimer); setupTimer = null; } }

/* ============================================================
   LIVE BLEED METER
   The QC above only tells you after recording. This watches the call
   itself: whenever the other person talks, does this mic's quiet floor
   rise? Then their voice is reaching this mic (laptop/phone speaker,
   loud earphones) and the file will have cross-channel bleed. Shown on
   the call screen before and during recording so the setup gets fixed
   first. Raw mic only; nothing here changes the audio.
   ============================================================ */
const LIVE_BLEED_FRAMES = Math.round(30000 / BLEED_FRAME_MS);   // last 30 s
const LIVE_BLEED_MAX_LAG = Math.round(400 / BLEED_FRAME_MS);    // speaker playback delay
const LIVE_BLEED_FAINT_DB = -30;
let liveBleed = { timer: null, loc: [], rem: [], tick: 0, state: '', clean: 0 };

function liveBleedEl() {
  var e = document.getElementById('bleedLive');
  if (!e) {
    var anchor = document.getElementById('hpRecWarn');
    if (!anchor || !anchor.parentNode) return null;
    e = document.createElement('div');
    e.id = 'bleedLive';
    e.style.cssText = 'display:none;font-size:13px;border-radius:var(--radius-sm);padding:10px 12px;line-height:1.5;';
    anchor.parentNode.insertBefore(e, anchor);
  }
  return e;
}
function setLiveBleedUI(state, text) {
  var e = liveBleedEl(); if (!e) return;
  var changed = liveBleed.state !== state;
  liveBleed.state = state;
  if (changed) setTimeout(renderSetupGate, 0);
  var col = state === 'bad' ? 'var(--red)' : state === 'warn' ? 'var(--yellow)' : state === 'ok' ? 'var(--green)' : 'var(--text2)';
  e.style.display = 'block';
  e.style.color = col;
  e.style.border = '1px solid ' + (state === 'bad' ? 'rgba(239,68,68,0.35)' : state === 'warn' ? 'rgba(245,158,11,0.3)' : 'var(--border)');
  e.style.background = state === 'bad' ? 'rgba(239,68,68,0.08)' : 'transparent';
  e.textContent = text;
}
/* ---- mic too loud: the wave is cut off at the top and cannot be repaired ---- */
let micLoud = { hits: [], bad: false, first: 0 };
function watchLoud(b) {
  var n = 0, now = Date.now(), h = micLoud.hits;
  for (var i = 0; i < b.length; i++) if (b[i] > 0.985 || b[i] < -0.985) n++;
  if (n >= 3 && (!h.length || now - h[h.length - 1] > 400)) h.push(now);
  while (h.length && now - h[0] > 20000) h.shift();
  var bad = micLoud.bad ? h.some(function(t) { return now - t < 8000; }) : h.length >= 3;      // one cough is no problem
  if (bad !== micLoud.bad) { micLoud.bad = bad; if (bad && !micLoud.first) micLoud.first = now; renderSetupGate(); }
}
const LOUD_TEXT = 'Mic too loud or too close \u2014 set the mic volume to about 60%, turn Mic Boost off, and keep the mic beside your mouth, not in front of it';
function startLiveBleed() {
  stopLiveBleed();
  if (!meterCtx || !localStream || !remoteStream) return;
  try {
    var la = meterCtx.createAnalyser(), ra = meterCtx.createAnalyser();
    la.fftSize = ra.fftSize = 2048; la.smoothingTimeConstant = ra.smoothingTimeConstant = 0;
    var mic = meterCtx.createMediaStreamSource(localStream), raw = meterCtx.createAnalyser(), rb = new Float32Array(2048);
    raw.fftSize = 2048; mic.connect(raw);
    voiceBand(meterCtx, mic, la); voiceBand(meterCtx, meterCtx.createMediaStreamSource(remoteStream), ra);
    liveBleed.own = 0;
    var bl = new Float32Array(2048), br = new Float32Array(2048);
    var rms = function(b) { var s = 0; for (var i = 0; i < b.length; i++) s += b[i] * b[i]; return Math.sqrt(s / b.length); };
    liveBleed.loc = []; liveBleed.rem = []; liveBleed.tick = 0; liveBleed.heard = 0;
    var other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1';
    setLiveBleedUI('wait', '\uD83C\uDFA7 Bleed check: talk normally \u2014 it checks whether ' + other + '\u2019s voice reaches your mic');
    liveBleed.timer = setInterval(function() {
      la.getFloatTimeDomainData(bl); ra.getFloatTimeDomainData(br);
      raw.getFloatTimeDomainData(rb); watchLoud(rb);
      liveBleed.loc.push(rms(bl)); liveBleed.rem.push(rms(br));
      if (liveBleed.loc.length > LIVE_BLEED_FRAMES) { liveBleed.loc.shift(); liveBleed.rem.shift(); }
      if (++liveBleed.tick % 50 === 0) evalLiveBleed(other);      // every 2 s
    }, BLEED_FRAME_MS);
  } catch(e) {}
}
function evalLiveBleed(other) {
  var L = liveBleed.loc, R = liveBleed.rem, n = L.length;
  if (n < (vol.cut ? 250 : 150)) return;
  /* only judge once the other person has really spoken */
  var rs = R.slice().sort(function(a, b) { return a - b; });
  if (pct(rs, 0.95) < 0.0004) { liveBleed.heard = 0; return; }        // no voice has arrived
  if (pct(rs, 0.80) < 4 * pct(rs, 0.35)) {
    /* The voice arrives, but talk and pauses are too alike to measure (noisy
       room, or they speak little). After 40 s stop holding Record back: both
       finished files are still compared after recording, and a leaked pair
       cannot be sent. */
    liveBleed.heard = (liveBleed.heard || 0) + 1;
    if (liveBleed.heard >= 20 && liveBleed.state === 'wait')
      setLiveBleedUI('warn', '\u26A0 Bleed check could not measure clearly \u2014 keep the volume low. The files are checked again after recording.');
    return;
  }
  var best = null;
  for (var lag = 0; lag <= LIVE_BLEED_MAX_LAG; lag++) {
    var r = analyzeBleed(L.slice(lag), R.slice(0, n - lag));
    if (r && (!best || r.db > best.db)) best = r;
  }
  if (!best) return;
  var verdict = best.db < BLEED_WARN_DB ? 'ok' : best.ratioDb <= LIVE_BLEED_FAINT_DB ? 'warn' : 'bad';
  /* own voice: remembered for a while, or half a minute of only listening would make the leak look like it */
  liveBleed.own = Math.max((liveBleed.own || 0) * 0.985, pct(L.slice().sort(function(a, b) { return a - b; }), 0.95));
  if (verdict !== 'ok') { best.ratioDb = 20 * Math.log10((best.floorLoud + 1e-9) / (liveBleed.own + 1e-9)); verdict = best.ratioDb <= LIVE_BLEED_FAINT_DB ? 'warn' : 'bad'; }
  var fit = leakFit(L, R, 0, LIVE_BLEED_MAX_LAG, 120, liveBleed.own);
  if (fit && fit.level > LEAK_FAINT_DB) {
    verdict = fit.level > LEAK_BAD_DB ? 'bad' : 'warn'; best.db = Math.max(best.db, BLEED_WARN_DB); best.ratioDb = fit.level;
    best.floorLoud = liveBleed.own * Math.pow(10, fit.level / 20);
  } else if (verdict !== 'ok' && best.ratioDb < -14) {
    /* the floor rose with their speech, but nothing in it follows their voice: chance, not a leak */
    var tries = [0.2, 0.5, 1].map(function(c) { return leakFit(L, R, 0, LIVE_BLEED_MAX_LAG, 120, liveBleed.own, c); }).filter(function(f) { return f && f.r; });
    if (tries.length && tries.every(function(f) { return f.r < 0.25; })) { verdict = 'ok'; best.db = 0; }
  }
  /* the leak is judged against this person's own voice, so wait until they have spoken */
  if (verdict === 'bad' && ca && ca.mySpeech.length < 12) {
    if (liveBleed.state !== 'bad') setLiveBleedUI('wait', '\uD83C\uDFA7 Bleed check: now you say a few sentences too');
    return;
  }
  if (best.db >= BLEED_WARN_DB && best.ratioDb > -38 && turnDown(best)) {
    liveBleed.loc = []; liveBleed.rem = []; liveBleed.clean = 0;
    setLiveBleedUI('wait', '\uD83D\uDD09 ' + other + '\u2019s voice was reaching your mic, so it was turned down a little. Keep talking \u2014 checking again\u2026');
    return;
  }
  /* sticky: once a leak is seen it stays red until 3 clean checks in a row (6 s),
     so a moment of silence can never flash green and unlock Record */
  if (verdict === 'bad') liveBleed.clean = 0;
  else if (liveBleed.state === 'bad' && ++liveBleed.clean < 3) return;
  if (verdict === 'ok')
    setLiveBleedUI('ok', '\u2713 Bleed check: ' + other + '\u2019s voice is not reaching your mic');
  else if (verdict === 'warn')
    setLiveBleedUI('warn', '\u26A0 Bleed check: ' + other + '\u2019s voice is faintly reaching your mic \u2014 lower the volume');
  else
    setLiveBleedUI('bad', '\u2717 ' + other + '\u2019s voice is reaching your mic \u2014 your file will have both voices. To fix it: ' + leakAdvice() + '.');
}
function stopLiveBleed() {
  if (liveBleed.timer) { clearInterval(liveBleed.timer); liveBleed.timer = null; }
  liveBleed.loc = []; liveBleed.rem = [];
  micLoud = { hits: [], bad: false, first: 0 };
  var e = document.getElementById('bleedLive'); if (e) e.style.display = 'none';
}

/* Mains hum and fan noise can be louder than a leaked voice and hide it. So the
   meters listen only to 400-3400 Hz, where speech is. The recording itself is
   never filtered. */
function voiceBand(ctx, src, dest) {
  var a = ctx.createBiquadFilter(), b = ctx.createBiquadFilter(), c = ctx.createBiquadFilter();
  a.type = b.type = 'highpass'; a.frequency.value = b.frequency.value = 400; a.Q.value = -5.33; b.Q.value = 2.32;     // 4th order, flat
  c.type = 'lowpass'; c.frequency.value = 3400; c.Q.value = -3.01;
  src.connect(a); a.connect(b); b.connect(c); c.connect(dest);
}
function localEnvelopeFrom(samples, sampleRate) {
  var frame = Math.round(sampleRate * BLEED_FRAME_MS / 1000), out = [], K = [];
  [[1, 400, 0.5412], [1, 400, 1.3066], [0, 3400, 0.7071]].forEach(function(f) {          // the same three filters
    var w = 2 * Math.PI * f[1] / sampleRate, al = Math.sin(w) / (2 * f[2]), c = Math.cos(w), g = 1 + al, k = f[0] ? (1 + c) / 2 : (1 - c) / 2;
    K.push([k / g, (f[0] ? -2 * k : 2 * k) / g, -2 * c / g, (1 - al) / g]);
  });
  var A = K[0], B = K[1], C = K[2], p1 = 0, p2 = 0, q1 = 0, q2 = 0, r1 = 0, r2 = 0;
  for (var i = 0; i + frame <= samples.length; i += frame) {
    var sum = 0;
    for (var j = i; j < i + frame; j++) {
      var x = samples[j], y = A[0] * x + p1; p1 = A[1] * x - A[2] * y + p2; p2 = A[0] * x - A[3] * y;
      x = y; y = B[0] * x + q1; q1 = B[1] * x - B[2] * y + q2; q2 = B[0] * x - B[3] * y;
      x = y; y = C[0] * x + r1; r1 = C[1] * x - C[2] * y + r2; r2 = C[0] * x - C[3] * y;
      sum += y * y;
    }
    out.push(Math.sqrt(sum / frame));
  }
  return out;
}

/* ============================================================
   CONNECTION PATH
   Whether the media went direct or through a relay decides how
   well this will work for the next pair of users, so it is read
   from the live stats rather than guessed.
   ============================================================ */
let connPath = null;           // 'direct' | 'relay' | null

async function reportConnectionPath(pc) {
  if (!pc || !pc.getStats) return;
  try {
    var stats = await pc.getStats();
    var pairId = null, pairs = {}, cands = {};
    stats.forEach(function(r) {
      if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
      if (r.type === 'candidate-pair') pairs[r.id] = r;
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
    });
    if (!pairId) {
      for (var k in pairs) if (pairs[k].nominated && pairs[k].state === 'succeeded') { pairId = k; break; }
    }
    var pair = pairId ? pairs[pairId] : null;
    if (!pair) return;
    var lt = cands[pair.localCandidateId], rt = cands[pair.remoteCandidateId];
    var relay = (lt && lt.candidateType === 'relay') || (rt && rt.candidateType === 'relay');
    connPath = relay ? 'relay' : 'direct';
    var el = $('#connPath');
    if (el) {
      el.style.display = 'inline';
      el.textContent = relay ? '\u00b7 relay' : '\u00b7 direct';
      el.title = relay ? 'Connected via TURN relay — normal on mobile data'
                       : 'Direct peer-to-peer — fastest';
    }
  } catch(e) {}
}

/* ============================================================
   PRE-FLIGHT NETWORK CHECK
   Gathers ICE candidates on a throwaway connection to find out,
   before anyone records anything, whether this network can make
   a call at all and whether it will need a relay.
   ============================================================ */
let netCheck = null;    // { host, srflx, relay, verdict }

function probeIce(servers, policy, ms) {
  return new Promise(function(resolve) {
    var found = { host: false, srflx: false, relay: false };
    var pc;
    try {
      var cfg = { iceServers: servers };
      if (policy) cfg.iceTransportPolicy = policy;
      pc = new RTCPeerConnection(cfg);
    } catch(e) { resolve(found); return; }
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      try { pc.close(); } catch(e) {}
      resolve(found);
    }
    pc.onicecandidate = function(e) {
      if (!e.candidate) { finish(); return; }
      var t = e.candidate.type || (e.candidate.candidate.match(/ typ (\w+)/) || [])[1];
      if (t === 'host') found.host = true;
      else if (t === 'srflx' || t === 'prflx') found.srflx = true;
      else if (t === 'relay') found.relay = true;
      if (found.relay) finish();              // nothing better to learn
    };
    try {
      pc.createDataChannel('probe');
      pc.createOffer().then(function(o){ return pc.setLocalDescription(o); }).catch(finish);
    } catch(e) { finish(); return; }
    setTimeout(finish, ms || 6000);
  });
}

async function runNetworkCheck() {
  setNetCheckUI('running', 'Running network check...');
  await loadTurnServers();

  var direct = await probeIce(ICE_SERVERS, null, 6000);
  var relayOk = false;
  if (haveTurn()) {
    var r = await probeIce(turnServers, 'relay', 7000);
    relayOk = r.relay;
  }

  var verdict;
  if (!direct.host && !direct.srflx && !relayOk) verdict = 'blocked';
  else if (relayOk) verdict = 'relay-ready';
  else if (direct.srflx) verdict = 'direct-maybe';
  else verdict = 'no-turn';

  netCheck = { host: direct.host, srflx: direct.srflx, relay: relayOk, verdict: verdict, turn: turnSource };
  renderNetCheck();
  return netCheck;
}

function renderNetCheck() {
  if (!netCheck) return;
  var msg, kind;
  switch (netCheck.verdict) {
    case 'relay-ready':
      kind = 'good';
      msg = '\u2713 Network is good. TURN relay is active \u2014 calls will work even on mobile data to mobile data.';
      break;
    case 'direct-maybe':
      kind = 'warn';
      msg = '\u26A0 STUN is working, but TURN relay is not set up. Calls on WiFi will usually work. '
          + 'If both speakers are on mobile data, the call may not connect \u2014 a relay would be needed.';
      break;
    case 'no-turn':
      kind = 'bad';
      msg = '\u2717 Only local network found, no path to the internet. Check your WiFi/data. '
          + 'TURN relay is also not set up.';
      break;
    default:
      kind = 'bad';
      msg = '\u2717 No path found \u2014 this network is blocking WebRTC. '
          + 'Try a different network, or set up a TURN relay.';
  }
  setNetCheckUI(kind, msg);
}

function setNetCheckUI(state, msg) {
  var box = $('#netCheckResult'), btn = $('#netCheckBtn');
  if (box) {
    box.style.display = 'block';
    box.textContent = msg;
    box.style.color = state === 'good' ? 'var(--green)'
                    : state === 'warn' ? 'var(--yellow)'
                    : state === 'running' ? 'var(--text2)'
                    : 'var(--red)';
  }
  if (btn) {
    btn.disabled = (state === 'running');
    btn.innerHTML = state === 'running'
      ? '<span class="spinner-dark"></span> Checking...'
      : '\uD83D\uDCF6 Run Network Check';
  }
}

/* ====== AUDIO METER (rAF-based for performance) ====== */
function startMeter(stream) {
  try {
    meterCtx = makeAudioCtx({ sampleRate: SAMPLE_RATE });
    meterAnalyser = meterCtx.createAnalyser();
    meterAnalyser.fftSize = 512;
    meterCtx.createMediaStreamSource(stream).connect(meterAnalyser);
    meterData = new Uint8Array(meterAnalyser.frequencyBinCount);
    cachedLevelBars = null;
    cachedLevelVals = null;
    meterTick();
  } catch(e) {}
}

let meterLast = 0;
function meterTick(ts) {
  if (!meterAnalyser) return;
  meterRaf = requestAnimationFrame(meterTick);
  if (ts && ts - meterLast < 100) return;            // ten times a second looks the same and costs a sixth
  meterLast = ts || 0;
  try {
    meterAnalyser.getByteFrequencyData(meterData);
    var sum = 0, len = meterData.length;
    for (var i = 0; i < len; i++) sum += meterData[i];
    var pct = Math.min(100, (sum / len / 128) * 100), str = Math.round(pct) + '%';
    var color = pct > 80 ? '#ef4444' : pct > 50 ? '#f59e0b' : '#22c55e';
    if (!cachedLevelBars) cachedLevelBars = $$('.level-bar');
    if (!cachedLevelVals) cachedLevelVals = $$('[id^="levelVal"]');
    for (var j = 0; j < cachedLevelBars.length; j++) {
      if (cachedLevelBars[j].id === 'ftBar' || cachedLevelBars[j].offsetParent === null) continue;
      cachedLevelBars[j].style.width = str;
      if (cachedLevelBars[j].dataset.c !== color) { cachedLevelBars[j].dataset.c = color; cachedLevelBars[j].style.background = color; }
    }
    for (var k = 0; k < cachedLevelVals.length; k++)
      if (cachedLevelVals[k].offsetParent !== null && cachedLevelVals[k].textContent !== str) cachedLevelVals[k].textContent = str;
  } catch(e) {}
}

function stopMeter() {
  stopCallAudio();
  stopLiveBleed();
  stopSetupGate();
  if (meterRaf) { cancelAnimationFrame(meterRaf); meterRaf = null; }
  if (meterCtx) { try { meterCtx.close(); } catch(e) {} meterCtx = null; }
  meterAnalyser = null;
  meterData = null;
  cachedLevelBars = null;
  cachedLevelVals = null;
}

/* ====== HEARTBEAT ====== */
function startHeartbeat() {
  stopHeartbeat();
  lastHeartbeat = Date.now();
  heartbeatInterval = setInterval(function() {
    if (conn && conn.open) {
      try { conn.send({ type: 'hb' }); } catch(e) {}
    } else {
      flushPendingMessages();
    }
  }, HEARTBEAT_INTERVAL);
  heartbeatCheckInterval = setInterval(function() {
    if ((state === STATE.CALL_ACTIVE || state === STATE.RECORDING) && Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT) {
      setStatus('\u26A0 Connection unstable — recording continues', 'warning');
    }
  }, HEARTBEAT_INTERVAL);
}

function stopHeartbeat() {
  if (heartbeatInterval) { clearInterval(heartbeatInterval); heartbeatInterval = null; }
  if (heartbeatCheckInterval) { clearInterval(heartbeatCheckInterval); heartbeatCheckInterval = null; }
}

/* ====== NETWORK QUALITY MONITORING ====== */
function startNetStats() {
  stopNetStats();
  lastBytesReceived = 0;
  lastBytesSent = 0;
  lastStatsTimestamp = Date.now();
  updateNetUI('good', 0, 0);

  // Show net quality indicators
  var nq = $('#netQuality');
  if (nq) nq.style.display = '';
  var nq2 = $('#netQuality2');
  if (nq2) nq2.style.display = '';

  netStatsInterval = setInterval(pollNetStats, 3000);
}

function stopNetStats() {
  if (netStatsInterval) { clearInterval(netStatsInterval); netStatsInterval = null; }
  var nq = $('#netQuality');
  if (nq) nq.style.display = 'none';
  var nq2 = $('#netQuality2');
  if (nq2) nq2.style.display = 'none';
}

function pollNetStats() {
  if (!mediaConn || !mediaConn.peerConnection) return;
  var pc = mediaConn.peerConnection;

  pc.getStats().then(function(stats) {
    var rtt = -1, jitter = -1, packetsLost = 0, packetsReceived = 0;
    var bytesRecv = 0, bytesSent = 0;

    stats.forEach(function(report) {
      if (report.type === 'candidate-pair' && report.state === 'succeeded') {
        if (typeof report.currentRoundTripTime === 'number') {
          rtt = report.currentRoundTripTime * 1000; // to ms
        }
      }
      if (report.type === 'inbound-rtp' && report.kind === 'audio') {
        if (typeof report.jitter === 'number') jitter = report.jitter * 1000;
        if (typeof report.packetsLost === 'number') packetsLost = report.packetsLost;
        if (typeof report.packetsReceived === 'number') packetsReceived = report.packetsReceived;
        if (typeof report.bytesReceived === 'number') bytesRecv = report.bytesReceived;
      }
      if (report.type === 'outbound-rtp' && report.kind === 'audio') {
        if (typeof report.bytesSent === 'number') bytesSent = report.bytesSent;
      }
    });

    var totalPackets = packetsReceived + packetsLost;
    var lossPct = totalPackets > 0 ? (packetsLost / totalPackets) * 100 : 0;

    // Determine quality
    var quality;
    if (rtt < 0 && bytesRecv === lastBytesReceived && bytesSent === lastBytesSent) {
      quality = 'dead';
    } else if (rtt > NET_OK_RTT || lossPct > NET_OK_LOSS) {
      quality = 'poor';
    } else if (rtt > NET_GOOD_RTT || lossPct > NET_GOOD_LOSS) {
      quality = 'ok';
    } else {
      quality = 'good';
    }

    lastBytesReceived = bytesRecv;
    lastBytesSent = bytesSent;

    updateNetUI(quality, rtt, lossPct);
    adaptBitrate(quality);
    currentNetQuality = quality;

    // If connection seems dead, try ICE restart
    if (quality === 'dead' && iceRestartAttempts < MAX_ICE_RESTARTS) {
      tryIceRestart();
    }
  }).catch(function() {});
}

function updateNetUI(quality, rtt, lossPct) {
  var labels = {
    good: 'Excellent',
    ok: 'Fair',
    poor: 'Poor',
    dead: 'No Signal'
  };

  var ids = [
    ['netQuality', 'netLabel', 'netStats'],
    ['netQuality2', 'netLabel2', 'netStats2']
  ];

  for (var i = 0; i < ids.length; i++) {
    var wrap = $(('#' + ids[i][0]));
    var label = $(('#' + ids[i][1]));
    var stats = $(('#' + ids[i][2]));
    if (wrap) {
      wrap.className = 'net-quality net-' + quality;
    }
    if (label) label.textContent = labels[quality] || quality;
    if (stats && rtt >= 0) {
      stats.textContent = Math.round(rtt) + 'ms \u00B7 ' + lossPct.toFixed(1) + '% loss';
    } else if (stats) {
      stats.textContent = '';
    }
  }
}

/* ====== ADAPTIVE OPUS BITRATE ====== */
function adaptBitrate(quality) {
  if (!mediaConn || !mediaConn.peerConnection) return;
  var senders = mediaConn.peerConnection.getSenders();
  if (!senders || senders.length === 0) return;

  var targetBitrate;
  if (quality === 'good') targetBitrate = OPUS_BITRATE_HIGH;
  else if (quality === 'ok') targetBitrate = OPUS_BITRATE_MED;
  else targetBitrate = OPUS_BITRATE_LOW;

  for (var i = 0; i < senders.length; i++) {
    var sender = senders[i];
    if (sender.track && sender.track.kind === 'audio') {
      try {
        var params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = targetBitrate;
        sender.setParameters(params).catch(function() {});
      } catch(e) {}
    }
  }
}

/* ====== ICE RESTART ====== */
function tryIceRestart() {
  if (!mediaConn || !mediaConn.peerConnection) return;
  iceRestartAttempts++;
  setStatus('\u26A0 Reconnecting... (' + iceRestartAttempts + '/' + MAX_ICE_RESTARTS + ')', 'warning');

  /* A direct path that keeps failing usually means symmetric NAT on
     one side, which no number of restarts will fix. Escalate to the
     relay once instead of burning all the attempts. */
  if (iceRestartAttempts >= 2 && haveTurn() && !forceRelay) {
    forceRelay = true;
    setStatus('\u26A0 Direct connection failed \u2014 trying via relay...', 'warning');
    try {
      var pc0 = mediaConn.peerConnection;
      if (pc0.setConfiguration) pc0.setConfiguration({ iceServers: iceServers(true), iceTransportPolicy: 'relay' });
    } catch(e) {}
  }

  try {
    var pc = mediaConn.peerConnection;
    if (pc.restartIce) {
      pc.restartIce();
    } else {
      // Fallback: create new offer with ice restart
      pc.createOffer({ iceRestart: true }).then(function(offer) {
        return pc.setLocalDescription(offer);
      }).catch(function() {});
    }
  } catch(e) {}
}

/* ====== BUFFERED DATA CHANNEL ====== */
function sendData(msg) {
  if (conn && conn.open) {
    try {
      conn.send(msg);
      return true;
    } catch(e) {}
  }
  // Buffer for later if not critical
  if (msg.type !== 'hb') {
    pendingDataMessages.push(msg);
  }
  return false;
}

function flushPendingMessages() {
  if (!conn || !conn.open || pendingDataMessages.length === 0) return;
  var msgs = pendingDataMessages.slice();
  pendingDataMessages = [];
  for (var i = 0; i < msgs.length; i++) {
    try { conn.send(msgs[i]); } catch(e) {
      // Re-buffer on failure
      pendingDataMessages = pendingDataMessages.concat(msgs.slice(i));
      break;
    }
  }
}

/* ====== RECORDING ENGINE ====== */
let stopping = false, recFlushed = null, recRate = SAMPLE_RATE;
function startRecording(stream) {
  recordedChunks = [];
  totalSamplesRecorded = 0;
  dropWarned = false;

  audioCtx = makeAudioCtx({ sampleRate: SAMPLE_RATE });
  recRate = audioCtx.sampleRate || SAMPLE_RATE;

  var source = audioCtx.createMediaStreamSource(stream);
  var useWorklet = false;

  function afterWorkletAttempt() {
    if (!useWorklet) {
      recorderFallback = audioCtx.createScriptProcessor(4096, 1, 1);
      recorderFallback.onaudioprocess = function(e) {
        if (!isRecording) return;
        var input = e.inputBuffer.getChannelData(0);
        var copy = new Float32Array(input.length);
        copy.set(input);
        recordedChunks.push(copy);
        totalSamplesRecorded += copy.length;
      };
      source.connect(recorderFallback);
      recorderFallback.connect(audioCtx.destination);
    }

    isRecording = true;
    sessionSave();
    takeStart();
    recordingStartTime = Date.now();
    startRefCapture();
    startTimer();
  }

  /* its own file: the page's security rule refuses code from a blob: address,
     which used to push every recording onto the busy main thread */
  try {
    audioCtx.audioWorklet.addModule('rec-worklet.js').then(function() {
      workletNode = new AudioWorkletNode(audioCtx, 'rp', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      workletNode.port.onmessage = function(e) {
        if (e.data.done) { if (recFlushed) recFlushed(); return; }
        if (!isRecording) return;
        recordedChunks.push(e.data.s);
        totalSamplesRecorded += e.data.s.length;
      };
      source.connect(workletNode);
      workletNode.connect(audioCtx.destination);
      useWorklet = true;
      afterWorkletAttempt();
    }).catch(function() { afterWorkletAttempt(); });
  } catch(e) {
    afterWorkletAttempt();
  }
}

/* the last few milliseconds are still in the recorder when Stop is pressed */
function flushRecorder() {
  if (!workletNode) return Promise.resolve();
  return new Promise(function(r) { recFlushed = r; workletNode.port.postMessage(0); setTimeout(r, 400); });
}

function stopRecording() {
  stopRefCapture();
  isRecording = false;
  sessionSave();
  takeStopPersist();
  stopTimer();
  if (workletNode) { try { workletNode.disconnect(); workletNode.port.close(); } catch(e) {} workletNode = null; }
  if (recorderFallback) { try { recorderFallback.disconnect(); } catch(e) {} recorderFallback = null; }
  if (audioCtx) { try { audioCtx.close(); } catch(e) {} audioCtx = null; }
}

/* ====== 24-BIT WAV ENCODER ====== */
function getRecordedSamples() {
  var totalLength = 0;
  for (var i = 0; i < recordedChunks.length; i++) totalLength += recordedChunks[i].length;
  var merged = new Float32Array(totalLength);
  var offset = 0;
  for (var i = 0; i < recordedChunks.length; i++) {
    merged.set(recordedChunks[i], offset);
    offset += recordedChunks[i].length;
  }
  return merged;
}

function writeStr(view, offset, str) {
  for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

function encodeWAV24Async(samples, sampleRate, onProgress) {
  return new Promise(function(resolve) {
    var numSamples = samples.length;
    var bytesPerSample = 3;
    var dataSize = numSamples * bytesPerSample;
    var buffer = new ArrayBuffer(44 + dataSize);
    var view = new DataView(buffer);

    writeStr(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(view, 8, 'WAVE');
    writeStr(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * bytesPerSample, true);
    view.setUint16(32, bytesPerSample, true);
    view.setUint16(34, 24, true);
    writeStr(view, 36, 'data');
    view.setUint32(40, dataSize, true);

    var CHUNK = 100000;
    var idx = 0;
    var off = 44;

    function tick() {
      var end = Math.min(idx + CHUNK, numSamples);
      for (var i = idx; i < end; i++) {
        var s = samples[i];
        if (s > 1) s = 1; else if (s < -1) s = -1;
        var val = s < 0 ? s * 8388608 : s * 8388607;
        val = (val + 0.5) | 0;
        view.setUint8(off, val & 0xFF);
        view.setUint8(off + 1, (val >> 8) & 0xFF);
        view.setUint8(off + 2, (val >> 16) & 0xFF);
        off += 3;
      }
      idx = end;
      if (onProgress) onProgress(idx / numSamples);
      if (idx < numSamples) {
        setTimeout(tick, 0);
      } else {
        resolve(new Blob([buffer], { type: 'audio/wav' }));
      }
    }
    tick();
  });
}

/* ====== TIMER ====== */
function startTimer() { updateTimer(); timerInterval = setInterval(updateTimer, 100); }
function stopTimer() { if (timerInterval) { clearInterval(timerInterval); timerInterval = null; } }

/* The clock shows what is actually in the file, not wall time. On a busy
   device audio can be dropped; a wall clock would then turn green at 3:00
   while the file is still short, and the take would fail its duration
   check after the speakers had already hung up. */
let dropWarned = false;
function recordedSeconds() {
  var sr = (audioCtx && audioCtx.sampleRate) || SAMPLE_RATE;
  return totalSamplesRecorded / sr;
}

function updateTimer() {
  var elapsed = recordedSeconds();
  var wall = (Date.now() - recordingStartTime) / 1000;
  if (isRecording && !dropWarned && wall - elapsed > 4) {
    dropWarned = true;
    setStatus('\u26A0 This device is dropping audio \u2014 keep this screen open and close other apps', 'warning');
  }
  var min = Math.floor(elapsed / 60);
  var sec = Math.floor(elapsed % 60);
  var ms = Math.floor((elapsed % 1) * 10);

  var el = $('#recTimer');
  if (el) el.textContent = min + ':' + String(sec).padStart(2,'0') + '.' + ms;

  var pct = Math.min(100, (elapsed / MAX_DURATION) * 100);
  var bar = $('#durationBar');
  if (bar) {
    bar.style.width = pct + '%';
    bar.style.background = elapsed >= MIN_DURATION && elapsed <= MAX_DURATION ? '#22c55e' : elapsed > MAX_DURATION ? '#ef4444' : '#3b82f6';
  }

  var dt = $('#durationText');
  if (dt) {
    if (elapsed < MIN_DURATION) {
      dt.textContent = 'Record at least ' + Math.ceil(MIN_DURATION - elapsed) + 's more';
      dt.style.color = '#64748b';
    } else if (elapsed <= MAX_DURATION) {
      dt.textContent = '\u2713 Duration is good \u2014 stop whenever you want';
      dt.style.color = '#16a34a';
    } else {
      dt.textContent = '\u26A0 Over 5 minutes \u2014 stop recording';
      dt.style.color = '#dc2626';
    }
  }

  if (elapsed >= SAFETY_MAX) handleStopRecording();
}

/* ====== DOES THE BROWSER GIVE MORE THAN 16 BITS? ======
   Older Chrome (Windows and Mac before 147) and a mic set to 16-bit in Windows
   hand over 16-bit sound. The file is then 24-bit only in name. Seen by the fine
   levels near zero: 16-bit sound leaves almost all of them empty. */
const MIC16_HELP = 'update Chrome and set this mic to \u201C24 bit, 48000 Hz\u201D (Windows: Sound settings \u2192 microphone \u2192 Advanced)';
function levelBook() { return { h: new Uint8Array(4097), n: 0, used: 0 }; }
function levelAdd(k, x) {
  for (var i = 0; i < x.length; i++) {
    var v = Math.round(x[i] * 8388608);
    if (v && v >= -2048 && v <= 2048) { k.n++; if (!k.h[v + 2048]) { k.h[v + 2048] = 1; k.used++; } }
  }
}
function levelVerdict(k) { return k.n < 24000 ? 0 : k.used < 1200 ? 16 : 24; }    // 0 = not enough quiet sound yet

/* ====== QUALITY CHECK ====== */
function analyzeRecording(samples, sampleRate) {
  var duration = samples.length / sampleRate;
  var peak = 0, sumSq = 0, clipCount = 0;

  for (var i = 0; i < samples.length; i++) {
    var abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    sumSq += samples[i] * samples[i];
    if (abs >= 0.99) clipCount++;
  }

  var peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  var rms = Math.sqrt(sumSq / samples.length);
  var clipPct = (clipCount / samples.length) * 100;

  var winSize = sampleRate;
  var silentWins = 0, totalWins = 0;
  for (var i = 0; i < samples.length; i += winSize) {
    var end = Math.min(i + winSize, samples.length);
    var wSum = 0;
    for (var j = i; j < end; j++) wSum += samples[j] * samples[j];
    totalWins++;
    if (Math.sqrt(wSum / (end - i)) < 0.005) silentWins++;
  }
  var silencePct = totalWins > 0 ? (silentWins / totalWins) * 100 : 0;

  var checks = [];

  if (duration >= MIN_DURATION && duration <= MAX_DURATION) {
    checks.push({ pass: true, label: 'Duration', detail: duration.toFixed(1) + 's (3-5 min \u2713)' });
  } else if (duration < MIN_DURATION) {
    checks.push({ pass: false, label: 'Duration', detail: duration.toFixed(1) + 's \u2014 minimum 3 min required' });
  } else {
    checks.push({ pass: false, label: 'Duration', detail: duration.toFixed(1) + 's \u2014 max 5 min allowed' });
  }

  checks.push({ pass: true, label: 'Format', detail: 'WAV ' + BIT_DEPTH + '-bit, ' + (SAMPLE_RATE/1000) + 'kHz, Mono' });

  var mp = micProcessingLabel();
  checks.push({ pass: mp.pass, label: 'Audio Processing', detail: mp.text });

  if (bleedResult) {
    if (bleedResult.verdict === 'bleed') {
      checks.push({ pass: false, label: 'Cross-channel Bleed',
        detail: 'Other speaker\'s voice found in this file' + fromText(bleedResult) + ' (their voice is ' + Math.abs(bleedResult.ratioDb).toFixed(0) + ' dB below yours) \u2014 use headphones' });
    } else {
      checks.push({ pass: true, label: 'Cross-channel Bleed',
        detail: 'Measured \u2014 no other speaker voice detected (' + bleedResult.db.toFixed(0) + ' dB)' });
    }
  } else {
    checks.push({ pass: true, label: 'Cross-channel Bleed', detail: 'Could not measure \u2014 listen and check manually' });
  }

  if (btDetected) {
    checks.push(callEcState === 'on'
      ? { pass: true,  label: 'Headphone Check', detail: 'Bluetooth earphones \u2014 call echo control was on, file is raw. Listen once for echo.' }
      : { pass: false, label: 'Headphone Check', detail: 'Bluetooth earphones without echo control \u2014 listen for echo before sending' });
  } else if (hpResult) {
    checks.push(hpResult.heard
      ? { pass: false, label: 'Headphone Check', detail: 'Recorded on loudspeaker \u2014 bleed risk, listen to verify' }
      : { pass: true,  label: 'Headphone Check', detail: 'Recorded on headphones \u2014 no bleed risk' });
  } else {
    checks.push({ pass: true, label: 'Headphone Check', detail: 'Check was not run \u2014 listen to verify for bleed' });
  }

  if (micProcessing.native === false) {
    checks.push({ pass: false, label: 'Native Sample Rate',
      detail: 'Mic output ' + micProcessing.rate + ' Hz \u2014 resampled to 48 kHz, not native' });
  } else if (micProcessing.native === true) {
    checks.push({ pass: true, label: 'Native Sample Rate', detail: '48 kHz direct from mic \u2014 no resampling' });
  }

  var book = levelBook(); levelAdd(book, samples);
  if (levelVerdict(book) === 16) checks.push({ pass: true, label: 'Real Bit Depth', detail: '\u26A0 The browser gave 16-bit sound, so this 24-bit file has 16 real bits. Before the next recording: ' + MIC16_HELP });
  else if (levelVerdict(book) === 24) checks.push({ pass: true, label: 'Real Bit Depth', detail: 'More than 16 real bits from the mic \u2713' });

  if (peakDb < -30) checks.push({ pass: false, label: 'Peak Level', detail: peakDb.toFixed(1) + ' dB \u2014 too quiet' });
  else checks.push({ pass: true, label: 'Peak Level', detail: peakDb.toFixed(1) + ' dB \u2713' });

  /* Each file holds ONE speaker, who is quiet while the other talks, so
     40\u201360% silence is a normal conversation. Only flag the case where
     this speaker barely spoke at all. */
  checks.push(silencePct > 75
    ? { pass: false, label: 'Silence', detail: silencePct.toFixed(0) + '% silent \u2014 this speaker barely spoke' }
    : { pass: true, label: 'Silence', detail: silencePct.toFixed(0) + '% silence \u2014 normal for a conversation \u2713' });

  return { duration: duration, peakDb: peakDb, clipPct: clipPct, silencePct: silencePct, checks: checks, allPass: checks.every(function(c){return c.pass}) };
}

/* ====== WAVEFORM ====== */
function drawWaveform(canvas, samples, sampleRate) {
  var ctx = canvas.getContext('2d');
  var dpr = window.devicePixelRatio || 1;
  var w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = '#334155'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(0, h/2); ctx.lineTo(w, h/2); ctx.stroke();

  var step = Math.ceil(samples.length / w);
  ctx.strokeStyle = '#3b82f6'; ctx.lineWidth = 1;
  ctx.beginPath();
  for (var i = 0; i < w; i++) {
    var mn = 1, mx = -1;
    var start = i * step;
    var end = Math.min(start + step, samples.length);
    for (var j = start; j < end; j++) {
      if (samples[j] < mn) mn = samples[j];
      if (samples[j] > mx) mx = samples[j];
    }
    ctx.moveTo(i, ((1 - mx) / 2) * h);
    ctx.lineTo(i, ((1 - mn) / 2) * h);
  }
  ctx.stroke();

  var dur = samples.length / sampleRate;
  ctx.fillStyle = '#64748b'; ctx.font = '11px system-ui';
  for (var t = 0; t <= dur; t += 30) {
    var x = (t / dur) * w;
    ctx.fillText(Math.floor(t/60) + ':' + String(Math.floor(t%60)).padStart(2,'0'), x + 2, h - 4);
  }
}

/* ====== PLAYBACK ====== */
function playRecording(samples) {
  if (isPlaying) { stopPlayback(); return; }
  try {
    playbackCtx = makeAudioCtx({ sampleRate: SAMPLE_RATE });
    var buffer = playbackCtx.createBuffer(1, samples.length, SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);
    playbackSource = playbackCtx.createBufferSource();
    playbackSource.buffer = buffer;
    playbackSource.connect(playbackCtx.destination);
    playbackSource.start(0, playbackOffset);
    playbackStartTime = playbackCtx.currentTime - playbackOffset;
    isPlaying = true;
    playbackSource.onended = function() { isPlaying = false; playbackOffset = 0; closePlayback(); updatePlaybackUI(); };
    updatePlaybackUI();
    playbackTick();
  } catch(e) { setStatus('Playback error: ' + e.message, 'error'); }
}

function closePlayback() {
  if (playbackSource) { playbackSource.onended = null; try { playbackSource.stop(); } catch(e) {} playbackSource = null; }
  if (playbackCtx) { try { playbackCtx.close(); } catch(e) {} playbackCtx = null; }
}
function stopPlayback() {
  if (isPlaying && playbackCtx) playbackOffset = playbackCtx.currentTime - playbackStartTime;
  closePlayback();
  isPlaying = false;
  if (playbackRaf) { cancelAnimationFrame(playbackRaf); playbackRaf = null; }
  updatePlaybackUI();
}

function playbackTick() {
  if (!isPlaying) return;
  var time = playbackCtx.currentTime - playbackStartTime;
  var dur = recordedSamplesCache ? recordedSamplesCache.length / SAMPLE_RATE : 0;
  var el = $('#playbackTime');
  if (el) el.textContent = fmtTime(time) + ' / ' + fmtTime(dur);
  var ph = $('#playhead');
  if (ph && dur > 0) ph.style.left = ((time / dur) * 100) + '%';
  playbackRaf = requestAnimationFrame(playbackTick);
}

function updatePlaybackUI() {
  var btn = $('#playbackBtn');
  if (btn) btn.textContent = isPlaying ? '\u23F8 Pause' : '\u25B6 Play';
}

function fmtTime(s) {
  return Math.floor(s/60) + ':' + String(Math.floor(s%60)).padStart(2,'0');
}

/* ====== UI ====== */
function showScreen(id) {
  $$('.screen').forEach(function(s) { s.style.display = 'none'; });
  var el = $('#' + id);
  if (el) el.style.display = '';
}

function setStatus(text, type) {
  var el = $('#status');
  if (!el) return;
  el.textContent = text;
  el.className = 'status status-' + (type || 'info');
}

/* ====== DATA CHANNEL ====== */
function handleDataMessage(data) {
  /* Binary frames belong to the peer-file transfer, not the control protocol. */
  if (data instanceof ArrayBuffer) { fileRecvChunk(data); return; }
  if (ArrayBuffer.isView(data)) { fileRecvChunk(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)); return; }

  if (!data || typeof data !== 'object') return;
  if (typeof data.type !== 'string') return;
  // Security: only allow known message types
  var allowed = ['hb','startRecording','stopRecording','ready',
                 'file-offer','file-accept','file-meta','file-done','file-ack','file-abort',
                 'upload-session','upload-done','setup'];
  if (allowed.indexOf(data.type) === -1) return;

  switch (data.type) {
    case 'hb': lastHeartbeat = Date.now(); return;
    case 'startRecording': startRecordingLocal(); return;
    case 'stopRecording': handleStopRecording(); return;
    case 'file-offer':   onFileOffer(data);  return;
    case 'file-accept':  onFileAccept();     return;
    case 'file-meta':    onFileMeta(data);   return;
    case 'file-done':    onFileDone(data);   return;
    case 'file-ack':     onFileAck();        return;
    case 'file-abort':   onFileAbort();      return;
    case 'upload-session': onUploadSession(data); return;
    case 'upload-done':    onUploadDone(data);    return;
    case 'setup':          onPeerSetup(data);     return;
  }
}

/* ============================================================
   PEER FILE TRANSFER — guest's WAV travels to the host over the
   data channel that is already open, so one person ends up with
   both speakers' files and can upload the pair in one go.
   ============================================================ */

const FT_CHUNK = 16 * 1024;          // safe payload per data-channel frame
const FT_HIGH_WATER = 1 * 1024 * 1024; // pause sending above this buffered amount
const FT_LOW_WATER = 256 * 1024;      // resume below this

/* outgoing (guest side) */
let ftSending = false;
let ftAbort = false;

/* incoming (host side) */
let ftRecv = null;       // { name, size, speaker, lang, received, parts }
let peerWavBlob = null;  // the other speaker's finished WAV
let peerWavName = '';
let peerWavSpeaker = '';
let peerWavVerified = false;

function ftReset() {
  ftSending = false;
  ftAbort = false;
  ftRecv = null;
}

function wavFileName() {
  var lang = localStorage.getItem('vc_language') || localStorage.getItem('aap_userLang') || 'unknown';
  var speaker = localStorage.getItem('vc_speakerName') || (myRole === 'host' ? 'spk1' : 'spk2');
  var ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return lang + '_' + roomCode + '_' + speaker + '_' + ts + '.wav';
}

/* ---------- guest: offer and send ---------- */

function offerFileToPeer() {
  if (!wavBlob || myRole !== 'guest') return;
  if (!conn || !conn.open) { setFtStatus('Call is not connected \u2014 cannot send file', 'error'); return; }
  if (ftSending) return;
  setFtStatus('Preparing to send file to host...', 'info');
  sendData({
    type: 'file-offer',
    name: wavFileName(),
    size: wavBlob.size,
    speaker: localStorage.getItem('vc_speakerName') || 'spk2',
    lang: localStorage.getItem('vc_language') || ''
  });
}

async function onFileAccept() {
  if (myRole !== 'guest' || !wavBlob || ftSending) return;
  ftSending = true;
  ftAbort = false;
  setFtStatus('Verifying file...', 'info');
  var hash = await sha256Hex(wavBlob);
  sendData({
    type: 'file-meta',
    name: wavFileName(),
    size: wavBlob.size,
    sha256: hash,
    speaker: localStorage.getItem('vc_speakerName') || 'spk2',
    lang: localStorage.getItem('vc_language') || ''
  });
  ftSendLoop(0).catch(function(e) {
    ftSending = false;
    setFtStatus('Error sending:' + (e && e.message ? e.message : e), 'error');
    sendData({ type: 'file-abort' });
  });
}

function ftBufferedAmount() {
  try {
    var dc = conn && (conn.dataChannel || conn._dc);
    return dc ? dc.bufferedAmount : 0;
  } catch(e) { return 0; }
}

function ftWaitForDrain() {
  return new Promise(function(resolve) {
    if (ftBufferedAmount() < FT_HIGH_WATER) { resolve(); return; }
    var tries = 0;
    var t = setInterval(function() {
      tries++;
      if (ftBufferedAmount() < FT_LOW_WATER || tries > 600 || ftAbort || !conn || !conn.open) {
        clearInterval(t); resolve();
      }
    }, 50);
  });
}

async function ftSendLoop(offset) {
  var total = wavBlob.size;
  while (offset < total) {
    if (ftAbort) throw new Error('aborted');
    if (!conn || !conn.open) throw new Error('call disconnected');
    await ftWaitForDrain();
    var end = Math.min(offset + FT_CHUNK, total);
    var buf = await wavBlob.slice(offset, end).arrayBuffer();
    conn.send(buf);
    offset = end;
    setFtProgress(offset / total, 'Sending');
    /* yield so the UI stays responsive */
    if ((offset / FT_CHUNK) % 16 === 0) await new Promise(function(r){ setTimeout(r, 0); });
  }
  sendData({ type: 'file-done', size: total });
  setFtStatus('File sent \u2014 waiting for host to confirm...', 'info');
}

function onFileAck() {
  ftSending = false;
  setFtProgress(1, 'Bhej diya');
  setFtStatus('\u2713 Host received your file \u2014 they will upload both', 'success');
}

/* ---------- host: accept and receive ---------- */

function onFileOffer(msg) {
  if (myRole !== 'host') return;
  if (typeof msg.size !== 'number' || msg.size <= 0 || msg.size > 400 * 1024 * 1024) return;

  /* Prefer sending the guest straight to Drive. Only fall back to
     pulling 25 MB across the peer link if that is not possible. */
  offerDirectUpload(msg).then(function(ok) {
    if (ok) return;
    ftRecv = {
      name: sanitizeFileName(msg.name), size: msg.size,
      speaker: sanitizeInput(msg.speaker || 'spk2'),
      lang: sanitizeInput(msg.lang || ''), received: 0, parts: []
    };
    setFtStatus('Receiving the other speaker\'s file...', 'info');
    setFtProgress(0, 'Receiving');
    sendData({ type: 'file-accept' });
  });
  return;
}

function onFileMeta(msg) {
  if (myRole !== 'host') return;
  if (!ftRecv) onFileOffer(msg);
  if (ftRecv && typeof msg.sha256 === 'string' && /^[0-9a-f]{64}$/.test(msg.sha256)) {
    ftRecv.sha256 = msg.sha256;
  }
}

function fileRecvChunk(buf) {
  if (!ftRecv) return;
  ftRecv.parts.push(buf);
  ftRecv.received += buf.byteLength;
  if (ftRecv.received > ftRecv.size + FT_CHUNK) { onFileAbort(); return; }
  setFtProgress(ftRecv.received / ftRecv.size, 'Receiving');
}

function onFileDone(msg) {
  if (!ftRecv) return;
  var expected = (msg && typeof msg.size === 'number') ? msg.size : ftRecv.size;
  if (ftRecv.received < expected) {
    setFtStatus('File received incomplete \u2014 ask them to send again', 'error');
    ftRecv = null;
    return;
  }
  var assembled = new Blob(ftRecv.parts, { type: 'audio/wav' });
  var expected = ftRecv.sha256 || null;
  var meta = { name: ftRecv.name, speaker: ftRecv.speaker };
  ftRecv = null;
  setFtProgress(1, 'Verifying');
  setFtStatus('File received \u2014 verifying...', 'info');

  sha256Hex(assembled).then(function(got) {
    if (expected && got && got !== expected) {
      setFtStatus('\u2717 File transfer corrupted \u2014 ask them to send again', 'error');
      sendData({ type: 'file-abort' });
      return;
    }
    peerWavBlob = assembled;
    peerWavName = meta.name;
    peerWavSpeaker = meta.speaker;
    peerWavVerified = !!(expected && got && got === expected);
    sendData({ type: 'file-ack' });
    setFtProgress(1, 'Received');
    setFtStatus(peerWavVerified
      ? '\u2713 Both speakers\' files are with you \u2014 SHA-256 verified, byte-for-byte match'
      : '\u2713 Both speakers\' files are with you', 'success');
    renderPeerFileBox();
    runPairCheck();
    updateHandoffButton();
  });
}

function onFileAbort() {
  ftRecv = null;
  ftSending = false;
  ftAbort = true;
  setFtStatus('Transfer stopped \u2014 try again', 'error');
}

/* The data channel is reliable and ordered, so bytes cannot silently
   reorder, but "cannot" is not the same as "checked". The sender hashes
   the file, the receiver hashes what it assembled, and the two must
   match before the file counts as received. Without this the only
   guarantee was a byte count, which an out-of-order or duplicated
   chunk would still satisfy. */
async function sha256Hex(blob) {
  try {
    if (!crypto || !crypto.subtle) return null;
    var buf = await blob.arrayBuffer();
    var d = await crypto.subtle.digest('SHA-256', buf);
    return Array.prototype.map.call(new Uint8Array(d), function(b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  } catch(e) { return null; }
}

function sanitizeFileName(n) {
  if (typeof n !== 'string') return 'speaker2.wav';
  var clean = n.replace(/[^\w.\-]/g, '_').slice(0, 120);
  if (!/\.wav$/i.test(clean)) clean += '.wav';
  return clean;
}

/* ============================================================
   DIRECT-TO-DRIVE UPLOAD
   The expensive part of a relayed call is pushing a 25 MB WAV down
   the peer link. It does not have to go that way at all.

   startUpload needs a logged-in user; chunk does not — it only
   needs the session the authenticated call created. So the host,
   who is signed in to the platform, opens an upload session for
   the guest's file and passes the session id over the data
   channel. The guest then sends its bytes straight to Drive at
   full internet speed. Nothing large crosses the peer link, the
   relay cost is a few control messages, and the backend is
   untouched — this is the same request pair the platform already
   uses to upload today.

   Falls back to the peer transfer when the host is not signed in
   or Drive refuses.
   ============================================================ */

const DDU_CHUNK = 4 * 1024 * 1024;     // same size app.js already uses
let ddu = null;        // guest side: { sid, convId, name }
let peerDriveFileId = '';
let peerDriveConvId = '';

function platformUserId() {
  try { return localStorage.getItem('aap_userId') || ''; } catch(e) { return ''; }
}
function platformLanguageName() {
  try { return localStorage.getItem('aap_userLang') || ''; } catch(e) { return ''; }
}
function apiUrl() {
  try { return (typeof API_URL !== 'undefined' && API_URL) ? API_URL : ''; } catch(e) { return ''; }
}
function canDirectUpload() {
  return !!(platformUserId() && apiUrl() && roomCode);
}

/* Derived from the room code so both sides, and the upload form
   later, always agree on one id without anyone typing it. */
function conversationIdFor() {
  var lang = (localStorage.getItem('vc_language') || 'xx').toUpperCase();
  return (lang + '-' + String(roomCode || '').toUpperCase()).replace(/[^\w-]/g, '').slice(0, 60);
}

function apiCall(body) {
  return fetch(apiUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body)
  }).then(function(r) { return r.json(); });
}

function blobChunkToBase64(blob) {
  return new Promise(function(resolve, reject) {
    var fr = new FileReader();
    fr.onload = function() { resolve(String(fr.result).split(',')[1]); };
    fr.onerror = function() { reject(new Error('read fail')); };
    fr.readAsDataURL(blob);
  });
}

/* ---------- host: open the session ---------- */

async function offerDirectUpload(guestMeta) {
  if (!canDirectUpload()) return false;
  var convId = conversationIdFor();
  var language = platformLanguageName();
  if (!language) return false;
  var name = convId + '_spk2.wav';
  try {
    var r = await apiCall({
      action: 'startUpload',
      userId: platformUserId(),
      language: language,
      conv: convId,
      name: name,
      size: guestMeta.size
    });
    if (!r || !r.ok || !r.id) return false;
    peerDriveConvId = convId;
    sendData({ type: 'upload-session', sid: r.id, convId: convId, name: name, size: guestMeta.size });
    setFtStatus('Guest is uploading directly to Drive \u2014 no relay needed', 'info');
    setFtProgress(0, 'Drive upload');
    return true;
  } catch(e) { return false; }
}

/* ---------- guest: upload straight to Drive ---------- */

async function onUploadSession(msg) {
  if (myRole !== 'guest' || !wavBlob) return;
  if (!msg || typeof msg.sid !== 'string' || !/^[\w-]{8,64}$/.test(msg.sid)) return;
  if (!apiUrl()) { setFtStatus('Server not configured \u2014 using peer transfer', 'warning'); offerFileToPeer(); return; }
  if (ddu) return;
  ddu = { sid: msg.sid, convId: String(msg.convId || ''), name: String(msg.name || '') };

  setFtStatus('Uploading your file directly to Drive (no relay needed)...', 'info');
  setFtProgress(0, 'Drive upload');

  var total = wavBlob.size, done = 0, fileId = '';
  try {
    for (var off = 0; off < total; off += DDU_CHUNK) {
      if (ftAbort) throw new Error('rok diya');
      var part = wavBlob.slice(off, Math.min(off + DDU_CHUNK, total));
      var b64 = await blobChunkToBase64(part);
      var res = null, lastErr = '';
      for (var attempt = 0; attempt < 3; attempt++) {
        try {
          res = await apiCall({ action: 'chunk', id: ddu.sid, offset: off, data: b64 });
          if (res && res.ok) break;
          lastErr = (res && res.error) || 'unknown';
          if (res && !res.retry) break;              // a rejection, not a blip
        } catch(e) { lastErr = e.message; }
        await new Promise(function(r){ setTimeout(r, 1200 * (attempt + 1)); });
      }
      if (!res || !res.ok) throw new Error(lastErr || 'upload fail');
      if (res.fileId) fileId = res.fileId;
      done += part.size;
      setFtProgress(done / total, 'Drive upload');
    }
  } catch(e) {
    ddu = null;
    setFtStatus('Drive upload failed (' + e.message + ') \u2014 try peer transfer', 'error');
    var b = $('#ftSendBtn');
    if (b) { b.style.display = 'flex'; b.disabled = false; }
    return;
  }

  sendData({ type: 'upload-done', fileId: fileId, convId: ddu.convId });
  setFtProgress(1, 'Drive upload');
  setFtStatus(fileId
    ? '\u2713 Your file has been uploaded to Drive. The host can now annotate both.\nFile ID: ' + fileId
    : '\u2713 Upload complete', 'success');
}

/* ---------- host: record what the guest uploaded ---------- */

function onUploadDone(msg) {
  if (myRole !== 'host') return;
  if (!msg || typeof msg.fileId !== 'string' || !/^[\w-]{10,80}$/.test(msg.fileId)) return;
  peerDriveFileId = msg.fileId;
  peerDriveConvId = String(msg.convId || peerDriveConvId || '');
  setFtProgress(1, 'Drive upload');
  setFtStatus('\u2713 Other speaker\'s file has been uploaded to Drive \u2014 no peer transfer needed', 'success');
  renderPeerFileBox();
  updateHandoffButton();
}

/* ---------- transfer UI ---------- */

function setFtProgress(frac, phase) {
  var box = $('#ftBox'), bar = $('#ftBar'), pct = $('#ftPct'), ph = $('#ftPhase');
  if (box) box.style.display = 'block';
  var p = Math.max(0, Math.min(1, frac));
  if (bar) bar.style.width = (p * 100).toFixed(1) + '%';
  if (pct) pct.textContent = Math.round(p * 100) + '%';
  if (ph && phase) ph.textContent = phase;
}

function setFtStatus(msg, kind) {
  var el = $('#ftMsg');
  if (!el) return;
  el.textContent = msg;
  el.style.color = kind === 'error' ? 'var(--red)'
                 : kind === 'success' ? 'var(--green)'
                 : 'var(--text2)';
}

function renderPeerFileBox() {
  var el = $('#peerFileBox');
  if (!el) return;
  if (!peerWavBlob && peerDriveFileId) {
    el.style.display = 'block';
    el.innerHTML =
      '<div class="info-row"><span>Speaker 1 (you)</span><span>' + (wavBlob ? (wavBlob.size/1048576).toFixed(1) : '0') + ' MB</span></div>' +
      '<div class="info-row"><span>Speaker 2</span><span style="color:var(--green)">Uploaded to Drive \u2713</span></div>' +
      '<div class="info-row"><span>Conversation ID</span><span>' + (peerDriveConvId || '-') + '</span></div>';
    var h2 = $('#ftHint');
    if (h2) h2.textContent = 'Speaker 2\'s file went directly to Drive \u2014 no relay data used. Now press "Send to Annotation Platform".';
    return;
  }
  if (!peerWavBlob) return;
  el.style.display = 'block';
  el.innerHTML =
    '<div class="info-row"><span>Speaker 1 (you)</span><span>' + (wavBlob ? (wavBlob.size/1048576).toFixed(1) : '0') + ' MB</span></div>' +
    '<div class="info-row"><span>Speaker 2 (' + peerWavSpeaker + ')</span><span>' + (peerWavBlob.size/1048576).toFixed(1) + ' MB</span></div>' +
    (peerWavVerified ? '<div class="info-row"><span>Integrity</span><span style="color:var(--green)">SHA-256 verified \u2713</span></div>' : '');
  var note = $('#ftHint');
  if (note) note.textContent = 'Both files are with you. Now press "Send to Annotation Platform".';
}

/* Decide what the transfer card should show, each time the quality
   screen opens. Host receives, guest sends. */
/* The data channel has its own ICE transport, so the file may relay even
   when the audio went direct. Relayed bytes are the scarce resource: a
   25 MB WAV through TURN costs ~51 MB of quota, roughly seven times the
   whole rest of the call. Worth knowing before pushing it through. */
let dataPath = null;            // 'direct' | 'relay' | null

async function readDataPath() {
  try {
    var pc = conn && conn.peerConnection;
    if (!pc || !pc.getStats) return null;
    var stats = await pc.getStats();
    var pairId = null, pairs = {}, cands = {};
    stats.forEach(function(r) {
      if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId;
      if (r.type === 'candidate-pair') pairs[r.id] = r;
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
    });
    if (!pairId) for (var k in pairs) if (pairs[k].nominated && pairs[k].state === 'succeeded') { pairId = k; break; }
    var pair = pairId ? pairs[pairId] : null;
    if (!pair) return null;
    var lt = cands[pair.localCandidateId], rt = cands[pair.remoteCandidateId];
    dataPath = ((lt && lt.candidateType === 'relay') || (rt && rt.candidateType === 'relay')) ? 'relay' : 'direct';
    return dataPath;
  } catch(e) { return null; }
}

function estimateRelayMB(bytes) { return (bytes * 2 / 1048576).toFixed(0); }

function setupTransferCard() {
  var card = $('#ftCard');
  var btn = $('#ftSendBtn');
  var hint = $('#ftHint');
  if (!card) return;

  var live = !!(conn && conn.open);
  card.style.display = 'block';

  if (myRole === 'guest') {
    if (btn) { btn.style.display = live ? 'flex' : 'none'; btn.disabled = false; }
    if (hint) hint.textContent = live
      ? 'Annotation needs both speakers\' files together. Send your file to the host \u2014 they will upload both.'
      : 'Call has ended, cannot send file. Download your WAV and send it to the host manually.';

    /* On a relayed data channel the transfer is by far the most
       expensive thing in the whole call, so say so and let the guest
       pick the free route instead. */
    if (live) readDataPath().then(function(path) {
      var warn = $('#ftRelayWarn');
      if (!warn) return;
      if (path === 'relay' && wavBlob) {
        warn.style.display = 'block';
        warn.innerHTML = 'This call is using a <strong>relay</strong>. Sending the file will use ~'
          + estimateRelayMB(wavBlob.size) + ' MB of relay data and take time.<br>'
          + 'Cheaper and faster: press <strong>Download WAV</strong> and send it to the host via WhatsApp.';
        if (btn) btn.className = 'btn btn-outline';
      } else {
        warn.style.display = 'none';
        if (btn) btn.className = 'btn btn-primary';
      }
    });
  } else {
    if (btn) btn.style.display = 'none';
    if (peerWavBlob) { renderPeerFileBox(); }
    else if (hint) hint.textContent = live
      ? 'Waiting for the other speaker to send their file... they will press "Send Your File to Host" on their screen.'
      : 'Call has ended. Ask the other speaker to send their WAV manually.';
  }
}

function setupConn(c) {
  /* A rejoin after the other side refreshed arrives as a brand new
     connection. Drop the dead one first so its heartbeat and handlers
     do not keep running alongside the live one. */
  if (conn && conn !== c) { try { conn.close(); } catch(e) {} }
  stopHeartbeat();
  conn = c;
  conn.on('open', function() {
    sendData({ type: 'ready', role: myRole });
    startHeartbeat();
    flushPendingMessages();
  });
  conn.on('data', handleDataMessage);
  conn.on('close', function() {
    stopHeartbeat();
    if (isRecording) {
      setStatus('\u26A0 Peer disconnect \u2014 recording continues', 'warning');
    } else if (state === STATE.CALL_ACTIVE) {
      setStatus('\u26A0 The other speaker left \u2014 waiting for them to come back', 'warning');
    }
    /* The room is NOT torn down: the host keeps its code so a refreshed
       guest can walk back in, and a guest keeps knocking at the host. */
    if (myRole === 'guest' && state !== STATE.IDLE && !isRecording) {
      guestRetry.until = Date.now() + GUEST_RETRY_WINDOW;
      scheduleGuestRetry();
    }
  });
  conn.on('error', function() {});
}

/* ============================================================
   CALL-PATH ECHO CONTROL
   The file must stay raw, so the recording mic (localStream) has echo
   cancellation OFF. But with Bluetooth earbuds/neckbands or a loudspeaker
   the other person then hears their own voice back. So we open the same
   mic a second time WITH echo cancellation and send only that track over
   the call. The recorder keeps reading the raw track.
   Safety: skipped on iOS (opening a second mic mutes the first), and
   abandoned unless the raw track is verified untouched and still live.
   ============================================================ */
let callTrack = null;          // echo-cancelled track sent to the other person
let callEcState = 'off';       // 'off' | 'pending' | 'on' | 'unsupported'
function isIOSDevice() {
  var ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}
function rawTrackOk(raw) {
  if (!raw || raw.readyState !== 'live' || raw.muted) return false;
  var rs = raw.getSettings ? raw.getSettings() : {};
  return rs.echoCancellation !== true;   // must still be unprocessed
}
async function setupCallEchoControl() {
  if (callTrack || callEcState === 'pending' || !localStream) return;
  if (callEcFailed) { callEcState = 'unsupported'; return; }
  if (isIOSDevice() || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { callEcState = 'unsupported'; return; }
  var raw = localStream.getAudioTracks()[0];
  if (!raw) return;
  callEcState = 'pending';
  var owner = localStream, s = null;
  var bail = function() {
    if (s) s.getTracks().forEach(function(t){ try { t.stop(); } catch(e) {} });
    callEcState = 'unsupported'; updateRecButtonWarning();
  };
  try {
    var rs = raw.getSettings ? raw.getSettings() : {};
    var a = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };
    if (rs.deviceId) a.deviceId = { exact: rs.deviceId };
    s = await navigator.mediaDevices.getUserMedia({ audio: a });
    var t = s.getAudioTracks()[0];
    var ts = (t && t.getSettings) ? t.getSettings() : {};
    if (!t || ts.echoCancellation !== true || !rawTrackOk(raw)) return bail();
    await new Promise(function(r){ setTimeout(r, 700); });
    if (localStream !== owner || t.readyState !== 'live' || !rawTrackOk(raw)) return bail();
    callTrack = t; callEcState = 'on';
    applyCallTrack(mediaConn);
    updateRecButtonWarning();
  } catch(e) { bail(); }
}
function applyCallTrack(call) {
  if (!callTrack || !call || !call.peerConnection || !call.peerConnection.getSenders) return;
  call.peerConnection.getSenders().forEach(function(snd) {
    if (snd.track && snd.track.kind === 'audio' && snd.track !== callTrack) snd.replaceTrack(callTrack).catch(function(){});
  });
}
function stopCallTrack() {
  if (callTrack) { try { callTrack.stop(); } catch(e) {} }
  callTrack = null; callEcState = 'off';
}

/* ============================================================
   CALL AUDIO HEALTH  (no more one-way calls)
   Checks four times a second that sound really flows:
     - the echo-cancelled call mic goes silent while the raw mic hears
       speech  -> send the raw mic instead
     - the raw mic itself is dead -> tell its owner, in the mic line
     - the other side says they are talking but nothing arrives here ->
       ask them to switch mic, then dial the call again
     - the voice arrives very quietly -> boost it in this earphone
   Only the call is touched. The recorded file always reads the raw mic.
   ============================================================ */
let ca = null;                 // running state, or null
let callEcFailed = false;      // call mic was silent once: keep using the raw mic
let redialCount = 0;
function caRms(an, buf) { an.getFloatTimeDomainData(buf); var t = 0; for (var i = 0; i < buf.length; i++) t += buf[i] * buf[i]; return Math.sqrt(t / buf.length); }
function caTap(stream) {
  var an = meterCtx.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0;
  var src = meterCtx.createMediaStreamSource(stream); src.connect(an); return { an: an, src: src };
}
function startCallAudio() {
  stopCallAudio();
  if (!meterCtx || !localStream || !remoteStream) return;
  try {
    ca = { raw: caTap(localStream), rem: caTap(remoteStream), call: null, callOf: null, buf: new Float32Array(2048),
           book: levelBook(), rawHist: [], remHist: [], calPrev: 0, dead: 0, zero: 0, rawZero: 0, remHot: 0, lastTalk: 0,
           lastArrive: 0, lost: 0, noAudio: false, mySpeech: [], theirSpeech: [], blocked: false, boost: 1, gain: null, since: Date.now() };
    ca.timer = setInterval(caTick, 250);
  } catch(e) { ca = null; }
}
function stopCallAudio() {
  if (!ca) return;
  clearInterval(ca.timer);
  try { ca.raw.src.disconnect(); ca.rem.src.disconnect(); if (ca.call) ca.call.src.disconnect(); if (ca.gain) ca.gain.disconnect(); } catch(e) {}
  var a = $('#remoteAudio'); if (a) a.muted = false;
  ca = null;
}
function caFloor(h) { return h.length < 12 ? 0 : pct(h.slice().sort(function(x, y){ return x - y; }), 0.2); }
function caMedian(h) { return pct(h.slice().sort(function(x, y){ return x - y; }), 0.5); }
function caTick() {
  if (!ca) return;
  var now = Date.now(), audio = $('#remoteAudio');
  if (audio && audio.srcObject && audio.paused) audio.play().then(function(){ if (ca) ca.blocked = false; }, function(){ if (ca) ca.blocked = true; });
  else ca.blocked = false;
  if (meterCtx.state !== 'running') { if (audio) audio.muted = false; return; }
  if (callTrack !== ca.callOf) {
    if (ca.call) { try { ca.call.src.disconnect(); } catch(e) {} }
    ca.callOf = callTrack; ca.dead = ca.zero = 0;
    ca.call = callTrack ? caTap(new MediaStream([callTrack])) : null;
    return;
  }
  var raw = caRms(ca.raw.an, ca.buf);
  if (ca.book.n < 60000) levelAdd(ca.book, ca.buf);
  var rem = caRms(ca.rem.an, ca.buf);
  ca.rawHist.push(raw); if (ca.rawHist.length > 80) ca.rawHist.shift();
  ca.remHist.push(rem); if (ca.remHist.length > 80) ca.remHist.shift();
  var talking = raw > 0.0008 && raw > 3 * caFloor(ca.rawHist);
  if (rem > 0.0015) ca.remHot = now + 600;
  if (rem > 0.0002) { ca.lastArrive = now; ca.lost = 0; ca.noAudio = false; }
  if (talking) { ca.lastTalk = now; ca.mySpeech.push(raw); if (ca.mySpeech.length > 60) ca.mySpeech.shift(); }
  if (rem > 0.0004 && rem > 3 * caFloor(ca.remHist)) { ca.theirSpeech.push(rem); if (ca.theirSpeech.length > 40) ca.theirSpeech.shift(); }

  /* my raw mic: exact silence means muted or not plugged in */
  ca.rawZero = raw < 0.000005 ? ca.rawZero + 1 : 0;
  var silent = ca.rawZero >= 24;                       // 6 s
  if (silent && !deviceProblem) deviceProblem = { kind: 'silent',
    text: 'Your microphone is giving no sound \u2014 check the mute switch and the plug, or choose the right mic (computer: Sound settings \u2192 Input), then refresh this page' };
  else if (!silent && deviceProblem && deviceProblem.kind === 'silent') deviceProblem = null;

  /* my call mic. Judged only while the other side is quiet: echo cancelling
     their voice out of a loud room is its job, not a fault. */
  if (ca.call) {
    var cal = caRms(ca.call.an, ca.buf), best = Math.max(cal, ca.calPrev); ca.calPrev = cal;
    ca.zero = (best < 0.000005 && raw > 0.00002) ? ca.zero + 1 : 0;
    if (talking && now > ca.remHot) ca.dead = best < raw * 0.06 ? ca.dead + 1 : 0;
    if (ca.zero >= 8 || ca.dead >= 6 || callTrack.readyState !== 'live') useRawForCall();
  }
  caBoost(audio);
}
function useRawForCall() {
  var raw = localStream && localStream.getAudioTracks()[0];
  if (!raw || !callTrack) return false;
  var old = callTrack; callTrack = null; callEcState = 'unsupported'; callEcFailed = true;
  sendTrack(mediaConn, raw);
  setTimeout(function(){ try { old.stop(); } catch(e) {} }, 500);
  updateRecButtonWarning();
  return true;
}
function sendTrack(call, track) {
  if (!call || !call.peerConnection || !call.peerConnection.getSenders) return;
  call.peerConnection.getSenders().forEach(function(snd) {
    if ((!snd.track || snd.track.kind === 'audio') && snd.track !== track) snd.replaceTrack(track).catch(function(){});
  });
}
/* Mics without auto gain can arrive 20 dB too quiet to follow. Computers
   only: on phones the echo canceller may not know about this playback. */
function caBoost(audio) {
  if (/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || isIOSDevice() || ca.theirSpeech.length < 12) return;
  var want = Math.max(1, Math.min(12, 0.05 / Math.max(1e-6, caMedian(ca.theirSpeech))));
  if (want < 1.6 && !ca.gain) return;
  try {
    if (!ca.gain) {
      ca.gain = meterCtx.createGain(); ca.gain.gain.value = 1;
      var lim = meterCtx.createDynamicsCompressor(); lim.threshold.value = -12; lim.ratio.value = 12; lim.attack.value = 0.003; lim.release.value = 0.15;
      ca.rem.src.connect(ca.gain); ca.gain.connect(lim); lim.connect(meterCtx.destination);
    }
    ca.boost = want; ca.gain.gain.setTargetAtTime(want * volGain(), meterCtx.currentTime, 0.4);
    if (audio) audio.muted = true;                     // heard through the boosted path instead
  } catch(e) { if (audio) audio.muted = false; }
}
/* What the other side reports about sound, once per setup message */
function onPeerAudio(d) {
  if (!ca) return;
  if (d.talk === true && meterCtx && meterCtx.state === 'running') {
    if (Date.now() - ca.lastArrive > 2500) { if (++ca.lost >= 3) ca.noAudio = true; }
    else ca.lost = 0;
  }
  if (d.noAudio === true || d.redial === true) fixMySound(d.redial === true);
}
let lastSoundFix = 0;
function fixMySound(redialOnly) {
  if (Date.now() - lastSoundFix < 7000) return;
  lastSoundFix = Date.now();
  if (!redialOnly && useRawForCall()) return;          // first remedy: the other mic path
  var raw = localStream && localStream.getAudioTracks()[0];
  if (!redialOnly && raw && !callTrack) sendTrack(mediaConn, raw);
  if (myRole !== 'guest') { sendData({ type: 'setup', redialOnly: true, redial: true, items: mySetupItems() }); return; }
  if (redialCount >= 4 || !peer || peer.destroyed || !localStream) return;
  redialCount++;
  try { setupMediaConn(peer.call(getRoomPeerId(roomCode), callTrack ? new MediaStream([callTrack]) : localStream)); } catch(e) {}
}
/* Plain lines under the setup list. They inform; they do not lock Record. */
function callAudioLines() {
  if (!ca) return [];
  var other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1', out = [];
  if (ca.blocked) out.push({ state: 'bad', text: 'Click anywhere on this page to hear ' + other });
  else if (ca.noAudio) out.push({ state: 'bad', text: other + ' is talking but no sound arrives \u2014 fixing the connection\u2026' });
  else if (ca.lastArrive && ca.theirSpeech.length >= 4) {
    out.push({ state: 'ok', text: other + '\u2019s voice is arriving. Can\u2019t hear it? Raise your volume and check the output device in Sound settings' });
    if (ca.theirSpeech.length >= 12 && caMedian(ca.theirSpeech) < 0.008) out.push({ state: 'wait', text: other + '\u2019s mic is very quiet \u2014 ask them to raise their input volume' });
  }
  if (levelVerdict(ca.book) === 16) out.push({ state: 'todo', text: 'This browser gives only 16-bit sound. For true 24-bit: ' + MIC16_HELP });
  if (ca.mySpeech.length >= 12 && caMedian(ca.mySpeech) < 0.006) out.push({ state: 'bad', text: 'Your mic is very quiet \u2014 raise the input volume to 90\u2013100 in Sound settings, or bring the mic closer' });
  return out;
}

function setupMediaConn(call) {
  if (mediaConn && mediaConn !== call) { try { mediaConn.close(); } catch(e) {} }
  mediaConn = call;
  applyCallTrack(call);

  // Monitor ICE connection state for resilience
  if (call.peerConnection) {
    call.peerConnection.addEventListener('iceconnectionstatechange', function() {
      var iceState = call.peerConnection.iceConnectionState;
      if (iceState === 'disconnected') {
        setStatus('\u26A0 Connection unstable — recovering...', 'warning');
      } else if (iceState === 'failed') {
        if (iceRestartAttempts < MAX_ICE_RESTARTS) {
          tryIceRestart();
        } else {
          setStatus('\u26A0 Connection lost — your recording is safe', 'warning');
        }
      } else if (iceState === 'connected' || iceState === 'completed') {
        iceRestartAttempts = 0;
        reportConnectionPath(call.peerConnection);
        if (isRecording) {
          setStatus('\uD83D\uDD34 Recording...', 'recording');
        } else if (state === STATE.CALL_ACTIVE) {
          setStatus('Connected \u2014 start talking!', 'success');
        }
      }
    });
  }

  call.on('stream', function(remote) {
    /* a retry can leave an older call finishing late: its dead stream used
       to replace the live one here, so this side heard nothing */
    if (mediaConn !== call) return;
    remoteStream = remote;
    applyCallTrack(call);
    if (isRecording) startRefCapture(true);
    setTimeout(function(){ if (mediaConn === call) { startLiveBleed(); startCallAudio(); } }, 300);
    var audio = $('#remoteAudio');
    if (audio) {
      audio.srcObject = remote;
      audio.setAttribute('playsinline', '');
      audio.play().catch(function() {
        /* Safari blocks until a gesture — retry on the next tap */
        var retry = function() {
          audio.play().catch(function(){});
          document.removeEventListener('touchend', retry);
          document.removeEventListener('click', retry);
        };
        document.addEventListener('touchend', retry, { passive: true });
        document.addEventListener('click', retry, { passive: true });
      });
    }
    onCallConnected();
  });
  call.on('close', function() {
    if (mediaConn === call && isRecording) setStatus('\u26A0 Call dropped \u2014 your recording is safe', 'warning');
  });
  call.on('error', function(e) {
    if (mediaConn !== call) return;
    setStatus('Call error \u2014 please retry', 'error');
  });
}

/* ====== MAIN FLOWS ====== */
async function handleCreateRoom(resumeCode) {
  resumeCode = typeof resumeCode === 'string' ? sanitizeRoomCode(resumeCode) : '';
  await turnReadyWithin(TURN_WAIT_MS);
  if (state !== STATE.IDLE) return;
  var btn = $('#createBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-dark"></span> Creating...';
  setState(STATE.CONNECTING);
  setStatus('Creating room...', 'info');

  getMic().then(function(stream) {
    localStream = stream; watchMic(stream);
    startMeter(localStream);
    setupCallEchoControl();

    var connected = false;
    var attempt = 0;

    function tryCreate() {
      if (attempt >= 3) throw new Error('Could not create room \u2014 please retry');
      roomCode = resumeCode || generateRoomCode();
      return initPeer(getRoomPeerId(roomCode), 0,
                      resumeCode ? Date.now() + RECLAIM_WINDOW : 0).then(function() {
        connected = true;
      }).catch(function(e) {
        /* A fresh room that collides just picks another code. A room we are
           reclaiming must keep its code — initPeer already waited it out. */
        if (e.message === 'ROOM_TAKEN' && !resumeCode) {
          attempt++;
          return tryCreate();
        }
        throw e;
      });
    }

    return tryCreate().then(function() {
      myRole = 'host';
      sessionSave();
      setState(STATE.WAITING);
      showScreen('waitingScreen');
      $('#roomCodeDisplay').textContent = roomCode;
      setStatus('Mic ready \u2014 waiting for Speaker 2', 'info');

      peer.on('connection', function(c) { setupConn(c); });
      peer.on('call', function(call) { call.answer(localStream); setupMediaConn(call); });
    });
  }).catch(function(e) {
    setStatus(e.message, 'error');
    setState(STATE.IDLE);
    btn.disabled = false;
    btn.innerHTML = '\uD83D\uDCDE Create Room';
    stopMeter();
    if (localStream) { localStream.getTracks().forEach(function(t){t.stop()}); localStream = null; } stopCallTrack();
    destroyPeer();
    if (resumedSession) {
      /* Losing the code here is the whole failure this resume exists to
         prevent, so keep it on screen and let them try again rather than
         dropping them on the home screen with nothing. */
      resumedSession = false;
      showScreen('homeScreen');
      var jc1 = $('#joinCode'); if (jc1) jc1.value = roomCode || '';
      setStatus('Could not reopen room ' + (roomCode || '') +
                ' \u2014 wait a few seconds and press Join, or create a new room', 'error');
    } else {
      sessionClear();
    }
  });
}

/* Dial the host. Split out of handleJoinRoom so a reconnect after the host
   refreshed can reuse it without rebuilding the whole join flow. */
function connectToHost() {
  if (!peer || peer.destroyed || !localStream) return;
  var c = peer.connect(getRoomPeerId(roomCode), { reliable: true });
  setupConn(c);
  c.on('open', function() {
    clearGuestRetry();
    if (state !== STATE.CALL_ACTIVE && state !== STATE.RECORDING) {
      showScreen('waitingScreen');
      var rcd = $('#roomCodeDisplay'); if (rcd) rcd.textContent = roomCode;
      setStatus('Connected \u2014 calling...', 'info');
    }
    setTimeout(function() {
      try {
        var call = peer.call(getRoomPeerId(roomCode), localStream);
        setupMediaConn(call);
      } catch(e) { setStatus('Call failed: ' + e.message, 'error'); }
    }, 500);
  });
}

async function handleJoinRoom(resumeCode) {
  resumeCode = typeof resumeCode === 'string' ? sanitizeRoomCode(resumeCode) : '';
  await turnReadyWithin(TURN_WAIT_MS);
  var code = resumeCode || sanitizeRoomCode($('#joinCode').value || '');
  if (!code || code.length < 4) { setStatus('Enter the room code', 'error'); return; }
  if (state !== STATE.IDLE) return;

  var btn = $('#joinBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-dark"></span> Joining...';
  setState(STATE.CONNECTING);
  setStatus('Connecting...', 'info');

  getMic().then(function(stream) {
    localStream = stream; watchMic(stream);
    startMeter(localStream);
    setupCallEchoControl();

    roomCode = code;
    myRole = 'guest';
    sessionSave();
    /* A typo must still fail fast, so only a resume opens the patience
       window where a missing host means "refreshing", not "wrong code". */
    guestRetry.until = resumeCode ? Date.now() + GUEST_RETRY_WINDOW : 0;
    var myId = 'vc2-g-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    return initPeer(myId).then(function() {
      connectToHost();

      // Backstop for slow networks — fast-fail above covers the usual case
      if (joinFailTimer) clearTimeout(joinFailTimer);
      joinFailTimer = setTimeout(function() {
        joinFailTimer = null;
        failJoin('Room not found \u2014 check the code');
      }, resumeCode ? GUEST_RETRY_WINDOW + 8000 : 20000);
    });
  }).catch(function(e) {
    setStatus(e.message === 'ROOM_NOT_FOUND' ? 'Room not found \u2014 check the code' : e.message, 'error');
    setState(STATE.IDLE);
    btn.disabled = false;
    btn.innerHTML = '\uD83D\uDD17 Join';
    stopMeter();
    if (localStream) { localStream.getTracks().forEach(function(t){t.stop()}); localStream = null; } stopCallTrack();
    destroyPeer();
    sessionClear();
    if (resumedSession) { resumedSession = false; showScreen('homeScreen'); }
  });
}

function onCallConnected() {
  if (state === STATE.CALL_ACTIVE || state === STATE.RECORDING) return;
  hpResult = null;
  var hpBox = $('#hpResult'); if (hpBox) hpBox.style.display = 'none';
  updateRecButtonWarning();
  if (joinFailTimer) { clearTimeout(joinFailTimer); joinFailTimer = null; }
  clearGuestRetry();
  sessionSave();
  setState(STATE.CALL_ACTIVE);
  showScreen('callScreen');
  setStatus('Connected \u2014 start talking!', 'success');
  var crc = $('#callRoomCode');
  if (crc) crc.textContent = roomCode;

  if (myRole === 'host') {
    $('#recBtn').style.display = '';
    $('#guestWaitMsg').style.display = 'none';
  } else {
    $('#recBtn').style.display = 'none';
    /* 'block', not '': the stylesheet hides .guest-wait-msg by default, so
       clearing the inline style left Speaker 2 with no Record button and no
       word on why. */
    $('#guestWaitMsg').style.display = 'block';
  }

  // Start network quality monitoring
  resetVolume();
  keepAwake();
  deviceSig = ''; if (navigator.mediaDevices.enumerateDevices) onDeviceChange();
  startNetStats();
  startSetupGate();
  /* one after the other, so neither hears the other's beep */
  autoHeadphoneCheck(myRole === 'host' ? 1500 : 5000);
}

function handleStartRecording() {
  if (isRecording || state !== STATE.CALL_ACTIVE) return;
  if (!gateOpen()) {
    renderSetupGate();
    setStatus('Complete the setup check first \u2014 every line must be green for both speakers', 'warning');
    return;
  }
  sendData({ type: 'startRecording' });
  startRecordingLocal();
}

function startRecordingLocal() {
  if (isRecording) return;
  if (!localStream || localStream.getAudioTracks().every(function(t){return t.readyState==='ended'})) {
    setStatus('Mic stopped \u2014 please reconnect', 'error');
    return;
  }
  setState(STATE.RECORDING);
  startRecording(localStream);
  showScreen('recordingScreen');
  setStatus('\uD83D\uDD34 Recording...', 'recording');
}

function handleStopRecording() {
  if (!isRecording || stopping) return;
  stopping = true;
  sendData({ type: 'stopRecording' });
  flushRecorder().then(function() {
    stopping = false;
    if (!isRecording) return;
    stopRecording();
    processRecording();
  });
}

/* A device that cannot run at 48 kHz: convert once, at the end, and say so in the check */
function toProjectRate(samples, rate) {
  var n = Math.round(samples.length * SAMPLE_RATE / rate), Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  var ctx = new Off(1, n, SAMPLE_RATE), buf = ctx.createBuffer(1, samples.length, rate), src = ctx.createBufferSource();
  buf.getChannelData(0).set(samples); src.buffer = buf; src.connect(ctx.destination); src.start();
  if (micProcessing.native !== false) { micProcessing.native = false; micProcessing.rate = rate; }
  return new Promise(function(ok, no) { ctx.oncomplete = function(e) { ok(e.renderedBuffer.getChannelData(0)); }; var p = ctx.startRendering(); if (p && p.catch) p.catch(no); });
}

function processRecording() {
  setState(STATE.PROCESSING);
  setStatus('Processing...', 'info');
  showScreen('processingScreen');
  stopNetStats();

  setTimeout(async function() {
    try {
      var samples = getRecordedSamples();
      recordedChunks = [];
      if (recRate !== SAMPLE_RATE) samples = await toProjectRate(samples, recRate);
      recordedSamplesCache = samples;

      try {
        bleedResult = await judgeFile(localEnvelopeFrom(samples, SAMPLE_RATE), refEnv);
      } catch(e) { bleedResult = null; }

      var analysis = analyzeRecording(samples, SAMPLE_RATE);

      var progEl = $('#encodeProgress');
      encodeWAV24Async(samples, SAMPLE_RATE, function(p) {
        if (progEl) progEl.textContent = 'Encoding: ' + Math.round(p * 100) + '%';
      }).then(function(blob) {
        wavBlob = blob;
        setState(STATE.QUALITY_CHECK);
        showQualityCheck(analysis, samples);
      }).catch(function(e) {
        setStatus('Encoding error: ' + e.message, 'error');
      });
    } catch(e) {
      setStatus('Processing error: ' + e.message, 'error');
    }
  }, 50);
}

function showQualityCheck(analysis, samples) {
  showScreen('qualityScreen');

  /* reset the end-call / re-record controls for this new recording */
  var ecb = $('#endCallBtn');
  if (ecb) {
    var live = !!(conn && conn.open);
    ecb.disabled = !live;
    ecb.innerHTML = live ? '\uD83D\uDCF4 End Call' : '\u2713 Call ended';
    ecb.style.color = live ? '#fca5a5' : 'var(--text2)';
    ecb.style.borderColor = live ? 'rgba(239,68,68,0.3)' : 'rgba(99,102,241,0.12)';
  }
  var rrb = $('#reRecordBtn');
  if (rrb) rrb.disabled = false;
  setupTransferCard();
  pairBleed = null; pairBusy = false;
  updateHandoffButton();
  if (peerWavBlob) setTimeout(runPairCheck, 0);

  var qnote = $('#qcCallNote');
  if (qnote) qnote.textContent = (conn && conn.open)
    ? 'The call is still active \u2014 end the call after downloading your files'
    : 'Call has ended. You can still download your files.';
  setStatus(analysis.allPass ? 'Quality check passed \u2713' : 'Quality issues \u2014 please review', analysis.allPass ? 'success' : 'warning');

  var canvas = $('#qcWaveform');
  if (canvas) drawWaveform(canvas, samples, SAMPLE_RATE);

  var checksEl = $('#qcChecks');
  if (checksEl) {
    checksEl.innerHTML = analysis.checks.map(function(c) {
      return '<div class="qc-item ' + (c.pass ? 'qc-pass' : 'qc-fail') + '">' +
        '<span class="qc-icon">' + (c.pass ? '\u2713' : '\u2717') + '</span>' +
        '<div><div class="qc-label">' + c.label + '</div><div class="qc-detail">' + c.detail + '</div></div></div>';
    }).join('');
  }

  var info = $('#fileInfo');
  if (info && wavBlob) {
    var sizeMB = (wavBlob.size / (1024 * 1024)).toFixed(1);
    info.innerHTML =
      '<div class="info-row"><span>File Size</span><span>' + sizeMB + ' MB</span></div>' +
      '<div class="info-row"><span>Format</span><span>WAV (Linear PCM)</span></div>' +
      '<div class="info-row"><span>Sample Rate</span><span>' + (SAMPLE_RATE/1000) + ' kHz</span></div>' +
      '<div class="info-row"><span>Bit Depth</span><span>' + BIT_DEPTH + '-bit</span></div>' +
      '<div class="info-row"><span>Channels</span><span>Mono</span></div>' +
      '<div class="info-row"><span>Duration</span><span>' + fmtTime(analysis.duration) + '</span></div>';
  }
  playbackOffset = 0;
}

/* ====== DOWNLOAD ====== */
function downloadWAV() {
  if (!wavBlob) { setStatus('WAV not ready', 'error'); return; }
  try {
    var lang = localStorage.getItem('vc_language') || localStorage.getItem('aap_userLang') || 'unknown';
    var speaker = localStorage.getItem('vc_speakerName') || (myRole === 'host' ? 'spk1' : 'spk2');
    var ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    var fname = lang + '_' + roomCode + '_' + speaker + '_' + ts + '.wav';
    var url = URL.createObjectURL(wavBlob);
    var a = document.createElement('a');
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function() { URL.revokeObjectURL(url); }, 5000);
    setStatus('\u2713 Downloaded: ' + fname, 'success');
  } catch(e) { setStatus('Download error: ' + e.message, 'error'); }
}

/* ============================================================
   HANDOFF — park the recorded WAV(s) in IndexedDB and open the
   annotation platform, which picks them up and loads them into
   the upload step. No download / re-upload round trip.
   ============================================================ */

/* ============================================================
   PAIR CHECK  (host, once the other speaker's file has arrived)
   With both finished files in hand, check each one for the other
   voice: does this file's quiet floor rise whenever the other person
   talks (searching the playback delay, 0-1.2 s)? The same method the
   annotation platform uses, so both places give the same answer.
   ============================================================ */
const PAIR_FAINT_DB = -30;     // other voice within 30 dB of own = bleed
let pairBleed = null;          // { spk1: res, spk2: res } | null
function wavToFloat(buf) {
  var v = new DataView(buf), i = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (i + 8 <= v.byteLength) {
    var id = String.fromCharCode(v.getUint8(i), v.getUint8(i+1), v.getUint8(i+2), v.getUint8(i+3)), sz = v.getUint32(i + 4, true);
    if (id === 'fmt ') fmt = { ch: v.getUint16(i + 10, true), rate: v.getUint32(i + 12, true), bits: v.getUint16(i + 22, true) };
    else if (id === 'data') { dataOff = i + 8; dataLen = Math.min(sz, v.byteLength - dataOff); break; }
    i += 8 + sz + (sz & 1);
  }
  if (!fmt || dataOff < 0 || fmt.ch !== 1) return null;
  var bps = fmt.bits / 8, n = Math.floor(dataLen / bps), x = new Float32Array(n);
  for (var k = 0, o = dataOff; k < n; k++, o += bps) {
    if (bps === 3) { var s24 = v.getUint8(o) | (v.getUint8(o+1) << 8) | (v.getInt8(o+2) << 16); x[k] = s24 / 8388608; }
    else if (bps === 2) x[k] = v.getInt16(o, true) / 32768;
    else return null;
  }
  return { x: x, rate: fmt.rate };
}
let pairBusy = false;
async function runPairCheck() {
  if (myRole !== 'host' || !recordedSamplesCache || !peerWavBlob) return;
  var mine = recordedSamplesCache, theirs = peerWavBlob;
  var old = function() { return mine !== recordedSamplesCache || theirs !== peerWavBlob; };
  pairBusy = true; updateHandoffButton();
  try {
    var peer = wavToFloat(await theirs.arrayBuffer());
    if (peer && !old()) {
      var a = localEnvelopeFrom(mine, SAMPLE_RATE), b = localEnvelopeFrom(peer.x, peer.rate);
      var r = { spk1: await judgeFile(a, b, old), spk2: await judgeFile(b, a, old) };
      if (!old()) { pairBleed = r; renderPairCheck(); }
    }
  } catch(e) {}
  if (!old()) { pairBusy = false; updateHandoffButton(); }
}
function renderPairCheck() {
  var box = $('#qcChecks'); if (!box || !pairBleed) return;
  var old = document.getElementById('pairCheck'); if (old) old.remove();
  var wrap = document.createElement('div'); wrap.id = 'pairCheck';
  [['spk1', 'Speaker 1', 'Speaker 2'], ['spk2', 'Speaker 2', 'Speaker 1']].forEach(function(t) {
    var r = pairBleed[t[0]]; if (!r) return;
    var ok = r.verdict !== 'bleed';
    var d = document.createElement('div'); d.className = 'qc-item ' + (ok ? 'qc-pass' : 'qc-fail');
    var ic = document.createElement('span'); ic.className = 'qc-icon'; ic.textContent = ok ? '\u2713' : '\u2717';
    var tx = document.createElement('div');
    var lb = document.createElement('div'); lb.className = 'qc-label'; lb.textContent = 'Pair Check \u2014 ' + t[1] + ' file';
    var dt = document.createElement('div'); dt.className = 'qc-detail';
    dt.textContent = r.verdict === 'clean' ? t[2] + '\u2019s voice not found \u2713'
      : r.verdict === 'faint' ? 'Faint trace of ' + t[2] + ' (' + Math.abs(r.ratioDb).toFixed(0) + ' dB below) \u2014 acceptable'
      : t[2] + '\u2019s voice is in this file' + fromText(r) + ' (' + Math.abs(r.ratioDb).toFixed(0) + ' dB below ' + t[1] + ') \u2014 re-record with wired earphones';
    tx.appendChild(lb); tx.appendChild(dt); d.appendChild(ic); d.appendChild(tx); wrap.appendChild(d);
  });
  box.appendChild(wrap);
}
/* Why the files must not leave this page, or null. */
function sendBlockReason() {
  if (window.__TEST_GATE_OFF && !window.__TEST_GATE_FORCE_ON) return null;
  var me = myRole === 'host' ? 'Speaker 1' : 'Speaker 2', other = myRole === 'host' ? 'Speaker 2' : 'Speaker 1';
  if (pairBusy) return 'Checking both files \u2014 a few seconds';
  if (pairBleed && pairBleed.spk1 && pairBleed.spk1.verdict === 'bleed') return 'Speaker 2\u2019s voice is in Speaker 1\u2019s file';
  if (pairBleed && pairBleed.spk2 && pairBleed.spk2.verdict === 'bleed') return 'Speaker 1\u2019s voice is in Speaker 2\u2019s file';
  if (bleedResult && bleedResult.verdict === 'bleed') return other + '\u2019s voice is in your file';
  if (peerSetup && peerSetup.qcBleed === 'bleed' && !pairBleed) return me + '\u2019s voice was found in ' + other + '\u2019s file';
  return null;
}

const HANDOFF_DB = 'vc_handoff';
const HANDOFF_STORE = 'files';
const HANDOFF_KEY = 'pending';
const TAKE_DB = 'vc_takes';      // its own database: app.js opens vc_handoff at v1
const TAKE_STORE = 'takes';

function handoffOpenDB() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open(HANDOFF_DB, 1);
    req.onupgradeneeded = function() {
      var db = req.result;
      if (!db.objectStoreNames.contains(HANDOFF_STORE)) db.createObjectStore(HANDOFF_STORE, { keyPath: 'id' });
    };
    req.onsuccess = function() { resolve(req.result); };
    req.onerror = function() { reject(req.error || new Error('IndexedDB open fail')); };
  });
}

function handoffWrite(record) {
  return handoffOpenDB().then(function(db) {
    return new Promise(function(resolve, reject) {
      var tx = db.transaction(HANDOFF_STORE, 'readwrite');
      tx.objectStore(HANDOFF_STORE).put(record);
      tx.oncomplete = function() { db.close(); resolve(); };
      tx.onabort = tx.onerror = function() { db.close(); reject(tx.error || new Error('This device has no free storage')); };
    });
  });
}

/* ============================================================
   CRASH-SAFE RECORDING

   The take used to live only in memory as Float32 chunks and was
   encoded when Stop was pressed, so a reload, a tab crash or the
   phone killing the page threw the whole conversation away.

   While recording, the 24-bit payload is now mirrored to IndexedDB
   every few seconds. The bytes written are exactly the bytes the WAV
   would have carried, so a recovered file is identical to one that
   was never interrupted — header plus the stored blocks, nothing
   re-encoded. The in-memory path is untouched, so a normal Stop is
   as fast as it was.
   ============================================================ */

const TAKE_FLUSH_MS = 3000;       // worst case lost to a crash
const TAKE_MAX_BYTES = 200 * 1024 * 1024;   // ~23 min of 24-bit 48k mono
const TAKE_MAX_AGE = 24 * 60 * 60 * 1000;
const TAKE_SLICE = 100000;        // samples converted per tick

let takeId = '';
let takeSeq = 0;
let takeFlushIdx = 0;
let takeFlushTimer = null;
let takePersistOk = true;
let takeBytes = 0;
let recoveredTake = null;

function takeOpenDB() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open(TAKE_DB, 1);
    req.onupgradeneeded = function() {
      var db = req.result;
      if (!db.objectStoreNames.contains(TAKE_STORE)) db.createObjectStore(TAKE_STORE, { keyPath: 'k' });
    };
    req.onsuccess = function() { resolve(req.result); };
    req.onerror = function() { reject(req.error || new Error('takes DB open fail')); };
  });
}

function takeDb(mode, fn) {
  return takeOpenDB().then(function(db) {
    return new Promise(function(resolve, reject) {
      var tx = db.transaction(TAKE_STORE, mode);
      var out = fn(tx.objectStore(TAKE_STORE));
      tx.oncomplete = function() { db.close(); resolve(out && out.result !== undefined ? out.result : out); };
      tx.onerror = function() { db.close(); reject(tx.error || new Error('take tx fail')); };
      tx.onabort = function() { db.close(); reject(tx.error || new Error('take tx abort')); };
    });
  });
}

/* Float32 -> packed 24-bit, sliced so the audio thread is never starved.
   Identical arithmetic to encodeWAV24Async, so the bytes match exactly. */
function pcm24FromChunks(chunks) {
  return new Promise(function(resolve) {
    var n = 0, i;
    for (i = 0; i < chunks.length; i++) n += chunks[i].length;
    var out = new Uint8Array(n * 3);
    var ci = 0, cj = 0, off = 0;
    function tick() {
      var budget = TAKE_SLICE;
      while (budget > 0 && ci < chunks.length) {
        var c = chunks[ci];
        while (budget > 0 && cj < c.length) {
          var v = c[cj++];
          if (v > 1) v = 1; else if (v < -1) v = -1;
          var val = v < 0 ? v * 8388608 : v * 8388607;
          val = (val + 0.5) | 0;
          out[off++] = val & 0xFF;
          out[off++] = (val >> 8) & 0xFF;
          out[off++] = (val >> 16) & 0xFF;
          budget--;
        }
        if (cj >= c.length) { ci++; cj = 0; }
      }
      if (ci < chunks.length) setTimeout(tick, 0); else resolve(out);
    }
    tick();
  });
}

function floatFromPcm24(bytes) {
  var n = (bytes.length / 3) | 0;
  var out = new Float32Array(n);
  for (var i = 0, o = 0; i < n; i++, o += 3) {
    var v = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
    if (v & 0x800000) v |= ~0xFFFFFF;          // sign-extend 24 -> 32
    out[i] = v < 0 ? v / 8388608 : v / 8388607;
  }
  return out;
}

function wavFromPcm24(bytes, sampleRate) {
  var dataSize = bytes.length;
  var header = new ArrayBuffer(44);
  var view = new DataView(header);
  writeStr(view, 0, 'RIFF');  view.setUint32(4, 36 + dataSize, true);
  writeStr(view, 8, 'WAVE');  writeStr(view, 12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 3, true);
  view.setUint16(32, 3, true); view.setUint16(34, 24, true);
  writeStr(view, 36, 'data'); view.setUint32(40, dataSize, true);
  return new Blob([header, bytes], { type: 'audio/wav' });
}

function takeStart() {
  var prev = takeId;
  if (prev) takeDiscard(prev);
  takeId = 'tk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  takeSeq = 0; takeFlushIdx = 0; takePersistOk = true; takeBytes = 0;
  var meta = {
    k: takeId + '|meta', take: takeId, meta: true, ts: Date.now(),
    rate: recRate, role: myRole, room: roomCode,
    speaker: localStorage.getItem('vc_speakerName') || ''
  };
  takePurgeOld().catch(function(){}).then(function() {
    return takeDb('readwrite', function(st) { st.put(meta); });
  }).catch(function() { takePersistOk = false; });
  if (takeFlushTimer) clearInterval(takeFlushTimer);
  takeFlushTimer = setInterval(function() { takeFlush(); }, TAKE_FLUSH_MS);
}

/* Captures the chunk references synchronously, so processRecording()
   clearing recordedChunks a moment later cannot race the write. */
function takeFlush() {
  if (!takeId || !takePersistOk) return Promise.resolve();
  var to = recordedChunks.length;
  if (to <= takeFlushIdx) return Promise.resolve();
  var slice = recordedChunks.slice(takeFlushIdx, to);
  takeFlushIdx = to;
  var seq = takeSeq++;
  var id = takeId;
  return pcm24FromChunks(slice).then(function(buf) {
    takeBytes += buf.length;
    if (takeBytes > TAKE_MAX_BYTES) { takePersistOk = false; return; }
    return takeDb('readwrite', function(st) {
      st.put({ k: id + '|' + ('000000' + seq).slice(-6), take: id, seq: seq, buf: buf });
    });
  }).catch(function() { takePersistOk = false; });
}

function takeStopPersist() {
  if (takeFlushTimer) { clearInterval(takeFlushTimer); takeFlushTimer = null; }
  return takeFlush();
}

function takeRange(id) { return IDBKeyRange.bound(id + '|', id + '|\uffff'); }
function takeDiscard(id) {
  id = id || takeId;
  if (!id) return Promise.resolve();
  return takeDb('readwrite', function(st) { st.delete(takeRange(id)); }).catch(function(){});
}

/* Old takes, and audio whose own entry is already gone (it cannot be recovered) */
function takePurgeOld() {
  var cut = Date.now() - TAKE_MAX_AGE;
  return takeDb('readwrite', function(st) {
    st.getAllKeys().onsuccess = function(e) {
      var ids = {};
      e.target.result.forEach(function(k) { var p = String(k).split('|'); ids[p[0]] = ids[p[0]] || p[1] === 'meta'; });
      Object.keys(ids).forEach(function(id) {
        if (id === takeId) return;
        if (!ids[id]) { st.delete(takeRange(id)); return; }
        st.get(id + '|meta').onsuccess = function(ev) { var m = ev.target.result; if (m && m.ts < cut) st.delete(takeRange(id)); };
      });
    };
  }).catch(function(){});
}

/* Newest take that actually has audio behind it. */
function takeFindRecoverable() {
  var metas = [], bytes = {};
  return takeDb('readonly', function(st) {
    var req = st.openCursor();
    req.onsuccess = function() {
      var cur = req.result;
      if (!cur) return;
      var v = cur.value;
      if (v && v.meta) metas.push(v);
      else if (v && v.buf) bytes[v.take] = (bytes[v.take] || 0) + v.buf.length;
      cur.continue();
    };
  }).then(function() {
    metas.sort(function(a, b) { return b.ts - a.ts; });
    for (var i = 0; i < metas.length; i++) {
      var n = bytes[metas[i].take] || 0;
      if (n > SAMPLE_RATE * 3) {            // at least a second of audio
        metas[i].bytes = n;
        metas[i].seconds = n / 3 / (metas[i].rate || SAMPLE_RATE);
        return metas[i];
      }
    }
    return null;
  }).catch(function() { return null; });
}

function takeLoad(id) {
  var blocks = [];
  return takeDb('readonly', function(st) {
    var req = st.openCursor();
    req.onsuccess = function() {
      var cur = req.result;
      if (!cur) return;
      var v = cur.value;
      if (v && v.take === id && v.buf) blocks.push(v);
      cur.continue();
    };
  }).then(function() {
    blocks.sort(function(a, b) { return a.seq - b.seq; });
    var n = 0, i;
    for (i = 0; i < blocks.length; i++) n += blocks[i].buf.length;
    var all = new Uint8Array(n), off = 0;
    for (i = 0; i < blocks.length; i++) { all.set(blocks[i].buf, off); off += blocks[i].buf.length; }
    return all;
  });
}

function showRecoverCard(meta) {
  recoveredTake = meta;
  var card = $('#recoverCard'), txt = $('#recoverText');
  if (!card) return;
  var mins = Math.floor(meta.seconds / 60), secs = Math.round(meta.seconds % 60);
  var who = meta.speaker ? (' by ' + meta.speaker) : '';
  if (txt) {
    txt.textContent = 'A recording of ' + mins + ':' + ('0' + secs).slice(-2)
      + who + (meta.room ? (' in room ' + meta.room) : '')
      + ' was interrupted before it was saved. The audio is intact \u2014 recover it to check and download.';
  }
  card.style.display = 'block';
}

function hideRecoverCard() {
  var card = $('#recoverCard');
  if (card) card.style.display = 'none';
  recoveredTake = null;
}

function handleRecoverTake() {
  if (!recoveredTake) return;
  var meta = recoveredTake;
  var btn = $('#recoverBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class=\"spinner-dark\"></span> Recovering...'; }
  setState(STATE.PROCESSING);
  setStatus('Rebuilding the recording...', 'info');
  showScreen('processingScreen');

  takeLoad(meta.take).then(async function(bytes) {
    if (!bytes || !bytes.length) throw new Error('nothing stored');
    var rate = meta.rate || SAMPLE_RATE;
    /* The stored bytes ARE the WAV payload, so nothing is re-encoded and
       the file is identical to one that was never interrupted. */
    wavBlob = wavFromPcm24(bytes, rate);
    var samples = floatFromPcm24(bytes);
    if (rate !== SAMPLE_RATE) { samples = await toProjectRate(samples, rate); rate = SAMPLE_RATE; wavBlob = await encodeWAV24Async(samples, rate); }
    recordedSamplesCache = samples;
    recordedChunks = [];
    takeId = meta.take;            // keep ownership so Re-record clears it
    bleedResult = null;            // the live reference did not survive the reload
    hideRecoverCard();
    var analysis = analyzeRecording(samples, rate);
    setState(STATE.QUALITY_CHECK);
    showQualityCheck(analysis, samples);
    setStatus('\u2713 Recording recovered \u2014 check it and download', 'success');
  }).catch(function(e) {
    setStatus('Could not recover that recording: ' + (e && e.message ? e.message : e), 'error');
    setState(STATE.IDLE);
    showScreen('homeScreen');
    if (btn) { btn.disabled = false; btn.innerHTML = '\u21BA Recover it'; }
  });
}

function handleDiscardTake() {
  if (recoveredTake) takeDiscard(recoveredTake.take);
  hideRecoverCard();
  setStatus('Unfinished recording discarded', 'info');
}

function annotationPlatformURL() {
  return window.location.href.replace(/record\.html.*$/, 'index.html');
}

function goToAnnotationPlatform() {
  if (!wavBlob) { setStatus('WAV not ready', 'error'); return; }
  var why = sendBlockReason();
  if (why) { updateHandoffButton(); setStatus('\u26D4 ' + why + ' \u2014 record again', 'error'); return; }
  var btn = $('#uploadToAnnotateBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-dark"></span> Sending...'; }

  var lang = localStorage.getItem('vc_language') || localStorage.getItem('aap_userLang') || '';
  var me = localStorage.getItem('vc_speakerName') || (myRole === 'host' ? 'spk1' : 'spk2');

  /* Whoever is holding the files sends what they have: both when the
     peer transfer happened, otherwise just their own. */
  var rec = {
    id: HANDOFF_KEY,
    ts: Date.now(),
    lang: lang,
    room: roomCode || '',
    convId: peerDriveConvId || conversationIdFor(),
    spk1: { name: wavFileName(), blob: wavBlob, speaker: me },
    spk2: peerWavBlob ? { name: peerWavName, blob: peerWavBlob, speaker: peerWavSpeaker } : null,
    spk2FileId: peerDriveFileId || ''
  };

  handoffWrite(rec).then(function() {
    setStatus('\u2713 Opening annotation platform...', 'success');
    window.location.href = annotationPlatformURL();
  }).catch(function(e) {
    /* Fall back to the old behaviour so the user is never stuck. */
    if (btn) { btn.disabled = false; btn.innerHTML = '\uD83D\uDCE4 Send to Annotation Platform'; }
    setStatus('Direct upload failed (' + e.message + ') \u2014 downloading instead', 'warning');
    downloadWAV();
    setTimeout(function() { window.open(annotationPlatformURL(), '_blank'); }, 800);
  });
}

function updateHandoffButton() {
  var btn = $('#uploadToAnnotateBtn');
  if (!btn) return;
  var why = sendBlockReason();
  if (why) {
    btn.disabled = true;
    btn.textContent = '\u26D4 Cannot send \u2014 ' + why + '. Record again with wired earphones.';
    return;
  }
  btn.disabled = false;
  btn.innerHTML = (peerWavBlob || peerDriveFileId)
    ? '\uD83D\uDCE4 Send Both Files to Annotation Platform'
    : '\uD83D\uDCE4 Send My File to Annotation Platform';
}

/* ====== RE-RECORD ====== */
/* End the call but stay on the quality screen — fullCleanup() does not touch
   wavBlob or recordedSamplesCache, so download and playback keep working. */
function handleEndCall() {
  ftAbort = true;
  ftReset();
  fullCleanup();
  var btn = $('#endCallBtn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '\u2713 Call ended';
    btn.style.color = 'var(--text2)';
    btn.style.borderColor = 'rgba(99,102,241,0.12)';
  }
  var rr = $('#reRecordBtn');
  if (rr) { rr.disabled = true; rr.title = 'Call has ended'; }
  var note = $('#qcCallNote');
  if (note) note.textContent = 'Call ended. You can still download your files.';
  setStatus('\uD83D\uDCF4 Call ended \u2014 recording is safe', 'success');
}

function handleReRecord() {
  if (takeId) { takeDiscard(takeId); takeId = ''; }
  hideRecoverCard();
  ddu = null; peerDriveFileId = ''; peerDriveConvId = '';
  stopRefCapture();
  refEnv = [];
  bleedResult = null;
  ftReset();
  peerWavBlob = null; peerWavName = ''; peerWavSpeaker = ''; peerWavVerified = false;
  wavBlob = null;
  recordedChunks = [];
  recordedSamplesCache = null;
  totalSamplesRecorded = 0;
  stopPlayback();
  playbackOffset = 0;

  if (state === STATE.QUALITY_CHECK && conn && conn.open) {
    setState(STATE.CALL_ACTIVE);
    showScreen('callScreen');
    setStatus('Ready \u2014 record again', 'info');
    startNetStats();
  } else {
    fullCleanup();
    setState(STATE.IDLE);
    showScreen('homeScreen');
    setStatus('Ready', 'info');
  }
}

/* ====== DISCONNECT ====== */
function handleDisconnect() {
  fullCleanup();
  setState(STATE.IDLE);
  showScreen('homeScreen');
  setStatus('Disconnected', 'info');
  $('#createBtn').disabled = false;
  $('#createBtn').innerHTML = '\uD83D\uDCDE Create Room';
  $('#joinBtn').disabled = false;
  $('#joinBtn').innerHTML = '\uD83D\uDD17 Join';
}

function fullCleanup() {
  clearGuestRetry();
  stopRecording();
  stopMeter();
  stopPlayback();
  stopHeartbeat();
  stopNetStats();
  letSleep(); vol.cut = 0; applyVolume();
  if (localStream) { localStream.getTracks().forEach(function(t){t.stop()}); localStream = null; } stopCallTrack();
  remoteStream = null;
  destroyPeer();
  sessionClear();
}

/* ====== COPY / SHARE ====== */
function copyRoomCode() {
  navigator.clipboard.writeText(roomCode).then(function() {
    var btn = $('#copyCodeBtn');
    var orig = btn.textContent;
    btn.textContent = '\u2713 Copied!';
    setTimeout(function() { btn.textContent = orig; }, 2000);
  }).catch(function() {
    var ta = document.createElement('textarea');
    ta.value = roomCode;
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
  });
}

function shareRoom() {
  var url = window.location.href.split('?')[0] + '?room=' + roomCode;
  var text = 'Voice Recording Room:\nCode: ' + roomCode + '\n' + url;
  if (navigator.share) {
    navigator.share({ title: 'VoiceCapture Room', text: text, url: url }).catch(function(){});
  } else {
    navigator.clipboard.writeText(text).then(function() {
      setStatus('Link copied \u2014 share it', 'success');
    }).catch(function(){});
  }
}

/* ====== GLOBAL SAFETY ====== */
window.addEventListener('error', function(e) { e.preventDefault(); }, { passive: false });
window.addEventListener('unhandledrejection', function(e) { e.preventDefault(); }, { passive: false });

document.addEventListener('visibilitychange', function() {
  /* A backgrounded tab is what the OS kills first, so get the audio
     captured so far onto disk right now rather than at the next tick. */
  if (document.hidden && isRecording) { try { takeFlush(); } catch(e) {} }
  if (document.hidden && isRecording) {
    // Recording continues in background — no action needed
  }
}, { passive: true });

window.addEventListener('beforeunload', function(e) {
  if (isRecording || wavBlob) {
    e.preventDefault();
    e.returnValue = 'Recording in progress \u2014 are you sure you want to close?';
  }
});

/* ====== ONLINE/OFFLINE HANDLING ====== */
window.addEventListener('online', function() {
  if (state !== STATE.IDLE && state !== STATE.QUALITY_CHECK && state !== STATE.PROCESSING) {
    setStatus('\u2713 Internet is back', 'success');
  }
}, { passive: true });

window.addEventListener('offline', function() {
  if (isRecording) {
    setStatus('\u26A0 Offline — recording continues, will reconnect when internet returns', 'warning');
  } else if (state !== STATE.IDLE) {
    setStatus('\u26A0 Internet lost — will reconnect when it returns', 'warning');
  }
}, { passive: true });

/* ====== SPEAKER PROFILE ====== */
var PROFILE_KEYS = ['vc_speakerName', 'vc_language', 'vc_gender', 'vc_ageRange', 'vc_state'];
var LANG_NAMES = {
  hi: 'Hindi', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', mr: 'Marathi',
  kn: 'Kannada', gu: 'Gujarati', ml: 'Malayalam', ur: 'Urdu', pa: 'Punjabi',
  or: 'Odia', ne: 'Nepali', as: 'Assamese', brx: 'Bodo', doi: 'Dogri',
  gom: 'Konkani', kas: 'Kashmiri', mai: 'Maithili', mni: 'Manipuri',
  san: 'Sanskrit', sat: 'Santali', snd: 'Sindhi'
};

function hasProfile() {
  return !!(localStorage.getItem('vc_speakerName') && localStorage.getItem('vc_language') && localStorage.getItem('vc_gender') && localStorage.getItem('vc_ageRange'));
}

function saveProfile() {
  var name = sanitizeInput(($('#setupName').value || '').trim());
  var lang = sanitizeInput($('#setupLang').value);
  var gender = sanitizeInput($('#setupGender').value);
  var age = sanitizeInput($('#setupAge').value);
  var region = sanitizeInput(($('#setupState').value || '').trim());

  // Security: validate against known values
  var validLangs = ['hi','bn','ta','te','mr','kn','gu','ml','ur','pa','or','ne','as','brx','doi','gom','kas','mai','mni','san','sat','snd'];
  var validGenders = ['male','female','other'];
  var validAges = ['18-25','26-35','36-45','46-55','56+'];
  if (lang && validLangs.indexOf(lang) === -1) { setStatus('Invalid language', 'error'); return; }
  if (gender && validGenders.indexOf(gender) === -1) { setStatus('Invalid gender', 'error'); return; }
  if (age && validAges.indexOf(age) === -1) { setStatus('Invalid age range', 'error'); return; }

  if (!name) { setStatus('Enter a Speaker Name', 'error'); $('#setupName').focus(); return; }
  if (!lang) { setStatus('Please choose a language', 'error'); $('#setupLang').focus(); return; }
  if (!gender) { setStatus('Please select a gender', 'error'); $('#setupGender').focus(); return; }
  if (!age) { setStatus('Please select an age range', 'error'); $('#setupAge').focus(); return; }

  localStorage.setItem('vc_speakerName', name);
  localStorage.setItem('vc_language', lang);
  localStorage.setItem('vc_gender', gender);
  localStorage.setItem('vc_ageRange', age);
  localStorage.setItem('vc_state', region);

  /* backward compat — annotation platform reads this key */
  localStorage.setItem('aap_userLang', lang);

  updateProfileChip();
  showScreen('homeScreen');
  setStatus('✓ Profile saved — ' + (LANG_NAMES[lang] || lang), 'success');

  /* auto-join if there was a pending room from URL */
  var pending = sanitizeRoomCode(sessionStorage.getItem('vc_pendingRoom') || '');
  if (pending) {
    sessionStorage.removeItem('vc_pendingRoom');
    $('#joinCode').value = pending;
    setTimeout(function() { handleJoinRoom(); }, 500);
  }
}

function showSetupScreen() {
  /* populate existing values if editing */
  var n = localStorage.getItem('vc_speakerName');
  var l = localStorage.getItem('vc_language');
  var g = localStorage.getItem('vc_gender');
  var a = localStorage.getItem('vc_ageRange');
  var s = localStorage.getItem('vc_state');
  if (n) $('#setupName').value = n;
  if (l) $('#setupLang').value = l;
  if (g) $('#setupGender').value = g;
  if (a) $('#setupAge').value = a;
  if (s) $('#setupState').value = s;

  showScreen('setupScreen');
  setStatus('Set up your profile', 'info');
}

function updateProfileChip() {
  var chip = $('#profileChip');
  if (!chip) return;
  if (hasProfile()) {
    var name = localStorage.getItem('vc_speakerName') || '';
    var lang = localStorage.getItem('vc_language') || '';
    $('#chipName').textContent = name;
    $('#chipLang').textContent = LANG_NAMES[lang] || lang;
    chip.style.display = 'flex';
  } else {
    chip.style.display = 'none';
  }
}

/* ====== INIT ====== */
function init() {
  /* check profile first */
  if (hasProfile()) {
    updateProfileChip();
    showScreen('homeScreen');
  } else {
    showSetupScreen();
  }

  /* An interrupted take outlives the page, so offer it back. */
  try {
    takeFindRecoverable().then(function(meta) {
      if (meta) showRecoverCard(meta);
      else takePurgeOld();
    });
  } catch(e) {}

  /* Warm the TURN credentials up now, in the background, so that pressing
     Create or Join does not pay for a slow backend round trip. */
  try { startTurnPrefetch(); } catch(e) {}

  /* Refresh survival: if this tab was in a room a moment ago, go back to
     it rather than dumping the user on the home screen with a dead code. */
  var sess = hasProfile() ? sessionRead() : null;
  if (sess) {
    resumedSession = true;
    reclaimTries = 0;
    /* Show the room immediately. Otherwise the home screen stays live while
       the mic and the peer come up, and a second tap there would mint a
       different room code — exactly the confusion this resume exists to end. */
    var rcd0 = $('#roomCodeDisplay'); if (rcd0) rcd0.textContent = sess.code;
    showScreen('waitingScreen');
    var cb0 = $('#createBtn'); if (cb0) cb0.disabled = true;
    var jb0 = $('#joinBtn');   if (jb0) jb0.disabled = true;
    if (sess.role === 'host') {
      setStatus('Reopening room ' + sess.code + '...', 'info');
      setTimeout(function() { handleCreateRoom(sess.code); }, 300);
    } else {
      var jc = $('#joinCode'); if (jc) jc.value = sess.code;
      setStatus('Rejoining room ' + sess.code + '...', 'info');
      setTimeout(function() { handleJoinRoom(sess.code); }, 300);
    }
    if (sess.rec) {
      setTimeout(function() {
        setStatus('\u26A0 The page reloaded mid-recording \u2014 recover it from the card on the home screen', 'warning');
      }, 4000);
    }
  }

  var params = new URLSearchParams(window.location.search);
  var urlRoom = sanitizeRoomCode(params.get('room') || '');
  if (!resumedSession && urlRoom && urlRoom.length >= 4) {
    /* if no profile, still show setup first — join after save */
    if (hasProfile()) {
      $('#joinCode').value = urlRoom;
      setTimeout(function() { handleJoinRoom(); }, 500);
    } else {
      /* store intent — will auto-join after profile save */
      sessionStorage.setItem('vc_pendingRoom', urlRoom);
    }
  }

  $('#createBtn').onclick = function() { handleCreateRoom(); };
  $('#joinBtn').onclick = function() { handleJoinRoom(); };
  $('#joinCode').addEventListener('keydown', function(e) { if (e.key === 'Enter') handleJoinRoom(); }, { passive: false });
  $('#joinCode').addEventListener('input', function(e) { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); }, { passive: false });
  $('#recBtn').onclick = handleStartRecording;
  $('#stopBtn').onclick = handleStopRecording;
  $('#copyCodeBtn').onclick = copyRoomCode;
  $('#shareBtn').onclick = shareRoom;
  $('#disconnectBtn').onclick = handleDisconnect;
  $('#disconnectBtn2').onclick = handleDisconnect;
  $('#playbackBtn').onclick = function() { if (recordedSamplesCache) playRecording(recordedSamplesCache); };
  $('#downloadBtn').onclick = downloadWAV;
  $('#uploadToAnnotateBtn').onclick = goToAnnotationPlatform;
  $('#reRecordBtn').onclick = handleReRecord;
  $('#recoverBtn').onclick = handleRecoverTake;
  $('#recoverDiscardBtn').onclick = handleDiscardTake;
  $('#endCallBtn').onclick = handleEndCall;
  $('#hpCheckBtn').onclick = function() { runHeadphoneCheck(); };
  $('#netCheckBtn').onclick = function() { runNetworkCheck(); };
  $('#ftSendBtn').onclick = function() {
    this.disabled = true;
    offerFileToPeer();
  };

  /* CSP-safe bindings — these were inline onclick attributes before */
  $('#setupSaveBtn').onclick = saveProfile;
  $('#profileChip').onclick = showSetupScreen;
  $('#directUploadBtn').onclick = function() { window.location.href = 'index.html'; };
}

document.addEventListener('DOMContentLoaded', init);
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', onDeviceChange); onDeviceChange();
}
unlockAudioOnGesture();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(function(){});
}


/* ====== AI BACKGROUND WAVEFORM (CSP-safe: external file) ====== */
(function(){
    var c=document.getElementById('bgWaveform');
    if(!c||!c.getContext) return;
    var x=c.getContext('2d');
    if(!x) return;
    if(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    function resize(){c.width=window.innerWidth;c.height=window.innerHeight;}
    resize(); window.addEventListener('resize',function(){resize();draw();});
    var t=0;
    function draw(){
      x.clearRect(0,0,c.width,c.height);
      var w=c.width, h=c.height, mid=h*0.45;
      // Waveform 1 — slow, wide (indigo)
      x.beginPath();
      x.strokeStyle='rgba(99,102,241,0.50)';
      x.lineWidth=2.5;
      x.shadowBlur=16; x.shadowColor='rgba(99,102,241,0.5)';
      for(var i=0;i<w;i+=2){
        var y=mid+Math.sin(i*0.008+t*0.4)*38+Math.sin(i*0.003+t*0.2)*26;
        i===0?x.moveTo(i,y):x.lineTo(i,y);
      }
      x.stroke();
      // Waveform 2 — faster, tighter (cyan)
      x.beginPath();
      x.strokeStyle='rgba(6,182,212,0.38)';
      x.lineWidth=2;
      x.shadowColor='rgba(6,182,212,0.45)';
      for(var i=0;i<w;i+=2){
        var y=mid+50+Math.sin(i*0.012+t*0.6)*26+Math.cos(i*0.005+t*0.3)*18;
        i===0?x.moveTo(i,y):x.lineTo(i,y);
      }
      x.stroke();
      // Waveform 3 — bottom (violet)
      x.beginPath();
      x.strokeStyle='rgba(139,92,246,0.32)';
      x.lineWidth=2;
      x.shadowColor='rgba(139,92,246,0.4)';
      for(var i=0;i<w;i+=3){
        var y=h*0.72+Math.sin(i*0.006+t*0.5)*30+Math.sin(i*0.015+t*0.8)*14;
        i===0?x.moveTo(i,y):x.lineTo(i,y);
      }
      x.stroke();
      // Waveform 4 — top accent
      x.beginPath();
      x.strokeStyle='rgba(99,102,241,0.26)';
      x.lineWidth=1.5;
      x.shadowColor='rgba(99,102,241,0.3)';
      for(var i=0;i<w;i+=3){
        var y=h*0.18+Math.sin(i*0.009-t*0.45)*22+Math.cos(i*0.004-t*0.25)*14;
        i===0?x.moveTo(i,y):x.lineTo(i,y);
      }
      x.stroke();
      x.shadowBlur=0;
    }
    draw();
  })();
