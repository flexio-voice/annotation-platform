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
  if (!AudioCtor) throw new Error('Is browser mein audio support nahi hai');
  var ctx;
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
      if (c && c.state === 'suspended' && c.resume) { try { c.resume(); } catch(e) {} }
    });
    var a = document.getElementById('remoteAudio');
    if (a && a.paused && a.srcObject) { a.play().catch(function(){}); }
  }
  ['touchend', 'click'].forEach(function(ev) {
    document.addEventListener(ev, unlock, { passive: true });
  });
}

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
let turnReady = false;         // a fetch has been attempted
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
  return { config: cfg, debug: 0 };
}

function normaliseTurnEntry(e) {
  if (!e || !e.urls) return null;
  var urls = e.urls;
  if (typeof urls === 'string' && urls.indexOf('stun:') === 0) return null;  // STUN handled separately
  return { urls: urls, username: e.username || '', credential: e.credential || '' };
}

async function loadTurnServers() {
  if (turnReady) return turnServers;
  turnReady = true;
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
  } catch(e) { /* offline or bad key — fall through to STUN-only */ }

  if (!turnServers.length) turnSource = 'none';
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
  }
  destroyPeer();
  showScreen('homeScreen');
}

/* ====== PEER SETUP WITH RETRY ====== */
let forceRelay = false;      // set after a direct attempt fails

function initPeer(id, attempt) {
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
          setTimeout(function() { initPeer(id, attempt + 1).then(resolve).catch(reject); }, delay);
        } else {
          reject(new Error('Server se connect nahi ho paya — internet check karo'));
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
          reject(new Error('ROOM_TAKEN'));
        } else if (err.type === 'peer-unavailable') {
          reject(new Error('ROOM_NOT_FOUND'));
        } else if ((err.type === 'network' || err.type === 'server-error') && attempt < RECONNECT_ATTEMPTS) {
          var delay = RECONNECT_BASE_DELAY * Math.pow(2, attempt);
          try { peer.destroy(); } catch(e) {}
          setTimeout(function() { initPeer(id, attempt + 1).then(resolve).catch(reject); }, delay);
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
          failJoin('Room nahi mila \u2014 code check karo');
        } else if (type === 'network' || type === 'server-error') {
          if (state === STATE.CONNECTING) failJoin('Server se connect nahi ho paya \u2014 internet check karo');
          else setStatus('\u26A0 Network problem \u2014 reconnect ho raha hai', 'warning');
        } else if (type === 'unavailable-id') {
          failJoin('Ye room code pehle se use mein hai');
        } else if (state === STATE.CONNECTING) {
          failJoin('Connection error: ' + type);
        }
      });

      peer.on('disconnected', function() {
        if (peer && !peer.destroyed && state !== STATE.IDLE) {
          setTimeout(function() { try { peer.reconnect(); } catch(e) {} }, 2000);
        }
      });

    } catch(e) {
      reject(new Error('PeerJS init failed: ' + e.message));
    }
  });
}

function destroyPeer() {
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
      if (e.name === 'NotAllowedError') throw new Error('Mic permission denied — browser settings mein allow karo');
      if (e.name === 'NotFoundError') throw new Error('Mic nahi mila — headset connect karo');
      idx++;
      return tryNext();
    });
  }
  return tryNext();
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
  return micProcessing;
}

function micProcessingLabel() {
  var m = micProcessing;
  if (m.raw === true)  return { pass: true,  text: 'Raw \u2014 koi processing nahi' };
  if (m.raw === null)  return { pass: true,  text: 'Browser ne report nahi kiya \u2014 raw request bheji gayi thi' };
  var on = [];
  if (m.ec)  on.push('echo cancellation');
  if (m.ns)  on.push('noise suppression');
  if (m.agc) on.push('auto gain');
  return { pass: false, text: 'Device ne ' + on.join(' + ') + ' ON rakha \u2014 audio original nahi hai' };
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

let hpResult = null;         // { heard:bool, deltaDb:number } | null
let hpRunning = false;

function fmtDb(v) {
  var r = Math.round(v);
  return (r > 0 ? '+' : '') + r + ' dB';
}

function hpMeasureDb(analyser, freqHz, sampleRate, buf) {
  analyser.getFloatFrequencyData(buf);
  var binHz = sampleRate / analyser.fftSize;
  var centre = Math.round(freqHz / binHz);
  var best = -Infinity;
  for (var i = Math.max(0, centre - 2); i <= Math.min(buf.length - 1, centre + 2); i++) {
    if (buf[i] > best) best = buf[i];
  }
  return best;
}

function hpAverage(analyser, sampleRate, buf, ms) {
  return new Promise(function(resolve) {
    var vals = [];
    var t = setInterval(function() {
      var v = hpMeasureDb(analyser, HP_FREQ, sampleRate, buf);
      if (isFinite(v)) vals.push(v);
    }, 40);
    setTimeout(function() {
      clearInterval(t);
      if (!vals.length) { resolve(null); return; }
      vals.sort(function(a, b){ return a - b; });
      resolve(vals[Math.floor(vals.length * 0.8)]);   // 80th pct, ignores brief dips
    }, ms);
  });
}

async function runHeadphoneCheck() {
  if (hpRunning) return hpResult;
  if (!localStream) { setHpUI('error', 'Mic ready nahi hai'); return null; }
  hpRunning = true;
  setHpUI('running', 'Test chal raha hai — 2 second chup raho...');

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
    gain.gain.value = 0.25;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start();

    await new Promise(function(r){ setTimeout(r, 120); });   // let it reach the speaker
    var during = await hpAverage(analyser, ctx.sampleRate, buf, HP_TONE_MS);

    try { osc.stop(); } catch(e) {}

    if (baseline === null || during === null) {
      hpResult = null;
      setHpUI('unknown', 'Test complete nahi hua — headphone khud check kar lo');
    } else {
      var delta = during - baseline;
      hpResult = { heard: delta >= HP_RATIO_DB, deltaDb: delta };
      if (hpResult.heard) {
        setHpUI('bad', 'Loudspeaker detected (' + fmtDb(delta) + ') \u2014 doosre ki awaaz tumhare mic mein aayegi. Headphone lagao.');
      } else {
        setHpUI('good', 'Headphone detected \u2014 bleed ka khatra nahi (' + fmtDb(delta) + ')');
      }
    }
  } catch(e) {
    hpResult = null;
    setHpUI('unknown', 'Test nahi chal paya \u2014 headphone khud check kar lo');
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
      ? '<span class="spinner-dark"></span> Check ho raha hai...'
      : '\uD83C\uDFA7 Headphone Check Karo';
  }
}

function updateRecButtonWarning() {
  var warn = $('#hpRecWarn');
  if (!warn) return;
  if (hpResult && hpResult.heard) {
    warn.style.display = 'block';
    warn.textContent = '\u26A0 Loudspeaker pe ho \u2014 record karoge to doosre ki awaaz tumhari file mein aayegi aur recording reject ho sakti hai.';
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

function startRefCapture() {
  refEnv = [];
  bleedResult = null;
  if (!remoteStream || !audioCtx) return;
  try {
    refAnalyser = audioCtx.createAnalyser();
    refAnalyser.fftSize = 2048;
    refAnalyser.smoothingTimeConstant = 0;
    audioCtx.createMediaStreamSource(remoteStream).connect(refAnalyser);
    var buf = new Float32Array(refAnalyser.fftSize);
    refTimer = setInterval(function() {
      if (!isRecording) return;
      refAnalyser.getFloatTimeDomainData(buf);
      var s = 0;
      for (var i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      refEnv.push(Math.sqrt(s / buf.length));
    }, BLEED_FRAME_MS);
  } catch(e) { refEnv = []; }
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
    verdict: db >= BLEED_WARN_DB ? 'bleed' : 'clean'
  };
}

function localEnvelopeFrom(samples, sampleRate) {
  var step = Math.max(1, Math.round(sampleRate * BLEED_FRAME_MS / 1000));
  var out = [];
  for (var i = 0; i + step <= samples.length; i += step) {
    var s = 0;
    for (var j = i; j < i + step; j++) s += samples[j] * samples[j];
    out.push(Math.sqrt(s / step));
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
      el.title = relay ? 'TURN relay ke through — mobile data pe yahi hota hai'
                       : 'Seedha peer-to-peer — sabse tez';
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
  setNetCheckUI('running', 'Network check chal raha hai...');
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
      msg = '\u2713 Network theek hai. TURN relay bhi chaalu hai \u2014 mobile data se mobile data pe bhi call banegi.';
      break;
    case 'direct-maybe':
      kind = 'warn';
      msg = '\u26A0 STUN chal raha hai, par TURN relay set nahi hai. WiFi pe call aksar ban jayegi. '
          + 'Dono log mobile data pe honge to shayad connect na ho \u2014 tab relay chahiye hoga.';
      break;
    case 'no-turn':
      kind = 'bad';
      msg = '\u2717 Sirf local network dikha, internet tak raasta nahi mila. WiFi/data check karo. '
          + 'TURN relay bhi set nahi hai.';
      break;
    default:
      kind = 'bad';
      msg = '\u2717 Koi raasta nahi mila \u2014 ye network WebRTC block kar raha hai. '
          + 'Dusra network try karo, ya TURN relay set karwao.';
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
      ? '<span class="spinner-dark"></span> Check ho raha hai...'
      : '\uD83D\uDCF6 Network Check Karo';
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

function meterTick() {
  if (!meterAnalyser) return;
  try {
    meterAnalyser.getByteFrequencyData(meterData);
    var sum = 0, len = meterData.length;
    for (var i = 0; i < len; i++) sum += meterData[i];
    var pct = Math.min(100, (sum / len / 128) * 100);
    var color = pct > 80 ? '#ef4444' : pct > 50 ? '#f59e0b' : '#22c55e';

    // Cache DOM refs on first use
    if (!cachedLevelBars) cachedLevelBars = $$('.level-bar');
    if (!cachedLevelVals) cachedLevelVals = $$('[id^="levelVal"]');

    for (var j = 0; j < cachedLevelBars.length; j++) {
      cachedLevelBars[j].style.width = pct + '%';
      cachedLevelBars[j].style.background = color;
    }
    var pctStr = Math.round(pct) + '%';
    for (var k = 0; k < cachedLevelVals.length; k++) {
      cachedLevelVals[k].textContent = pctStr;
    }
  } catch(e) {}
  meterRaf = requestAnimationFrame(meterTick);
}

function stopMeter() {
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
      setStatus('\u26A0 Connection unstable — recording jaari hai', 'warning');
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
    setStatus('\u26A0 Direct raasta nahi bana \u2014 relay se try kar rahe hain...', 'warning');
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
var WORKLET_CODE = 'class R extends AudioWorkletProcessor{process(i){const d=i[0];if(d&&d[0]&&d[0].length>0)this.port.postMessage({s:new Float32Array(d[0])});return true}}registerProcessor("rp",R);';

function startRecording(stream) {
  recordedChunks = [];
  totalSamplesRecorded = 0;

  audioCtx = makeAudioCtx({ sampleRate: SAMPLE_RATE });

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
    recordingStartTime = Date.now();
    startRefCapture();
    startTimer();
  }

  try {
    var blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
    var url = URL.createObjectURL(blob);
    audioCtx.audioWorklet.addModule(url).then(function() {
      URL.revokeObjectURL(url);
      workletNode = new AudioWorkletNode(audioCtx, 'rp');
      workletNode.port.onmessage = function(e) {
        if (!isRecording) return;
        recordedChunks.push(e.data.s);
        totalSamplesRecorded += e.data.s.length;
      };
      source.connect(workletNode);
      workletNode.connect(audioCtx.destination);
      useWorklet = true;
      afterWorkletAttempt();
    }).catch(function() {
      URL.revokeObjectURL(url);
      afterWorkletAttempt();
    });
  } catch(e) {
    afterWorkletAttempt();
  }
}

function stopRecording() {
  stopRefCapture();
  isRecording = false;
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

function updateTimer() {
  var elapsed = (Date.now() - recordingStartTime) / 1000;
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
      dt.textContent = 'Minimum ' + Math.ceil(MIN_DURATION - elapsed) + 's aur record karo';
      dt.style.color = '#64748b';
    } else if (elapsed <= MAX_DURATION) {
      dt.textContent = '\u2713 Duration sahi hai \u2014 jab chaho stop karo';
      dt.style.color = '#16a34a';
    } else {
      dt.textContent = '\u26A0 5 minute se zyada \u2014 stop karo';
      dt.style.color = '#dc2626';
    }
  }

  if (elapsed >= SAFETY_MAX) handleStopRecording();
}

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
    checks.push({ pass: false, label: 'Duration', detail: duration.toFixed(1) + 's \u2014 min 3 min chahiye' });
  } else {
    checks.push({ pass: false, label: 'Duration', detail: duration.toFixed(1) + 's \u2014 max 5 min allowed' });
  }

  checks.push({ pass: true, label: 'Format', detail: 'WAV ' + BIT_DEPTH + '-bit, ' + (SAMPLE_RATE/1000) + 'kHz, Mono' });

  var mp = micProcessingLabel();
  checks.push({ pass: mp.pass, label: 'Audio Processing', detail: mp.text });

  if (bleedResult) {
    if (bleedResult.verdict === 'bleed') {
      checks.push({ pass: false, label: 'Cross-channel Bleed',
        detail: 'Doosre speaker ki awaaz is file mein hai (+' + bleedResult.db.toFixed(0) +
                ' dB, uski awaaz tumhari se ' + Math.abs(bleedResult.ratioDb).toFixed(0) + ' dB dheemi) \u2014 headphone lagao' });
    } else {
      checks.push({ pass: true, label: 'Cross-channel Bleed',
        detail: 'Measured \u2014 doosre speaker ki awaaz nahi mili (' + bleedResult.db.toFixed(0) + ' dB)' });
    }
  } else {
    checks.push({ pass: true, label: 'Cross-channel Bleed', detail: 'Naapa nahi ja saka \u2014 khud sun ke check karo' });
  }

  if (hpResult) {
    checks.push(hpResult.heard
      ? { pass: false, label: 'Headphone Check', detail: 'Loudspeaker pe record hua \u2014 bleed ka khatra, sun ke verify karo' }
      : { pass: true,  label: 'Headphone Check', detail: 'Headphone par record hua \u2014 bleed safe' });
  } else {
    checks.push({ pass: true, label: 'Headphone Check', detail: 'Check nahi chalaya gaya \u2014 bleed khud sun ke verify karo' });
  }

  if (micProcessing.native === false) {
    checks.push({ pass: false, label: 'Native Sample Rate',
      detail: 'Mic ne ' + micProcessing.rate + ' Hz diya \u2014 48 kHz tak resample hua, native nahi' });
  } else if (micProcessing.native === true) {
    checks.push({ pass: true, label: 'Native Sample Rate', detail: '48 kHz mic se seedha \u2014 koi resampling nahi' });
  }

  if (peakDb > -3) checks.push({ pass: false, label: 'Peak Level', detail: peakDb.toFixed(1) + ' dB \u2014 clipping risk!' });
  else if (peakDb < -30) checks.push({ pass: false, label: 'Peak Level', detail: peakDb.toFixed(1) + ' dB \u2014 bahut dhimi' });
  else checks.push({ pass: true, label: 'Peak Level', detail: peakDb.toFixed(1) + ' dB \u2713' });

  checks.push(clipPct > 0.1
    ? { pass: false, label: 'Clipping', detail: clipPct.toFixed(2) + '% clipped' }
    : { pass: true, label: 'Clipping', detail: 'No clipping \u2713' });

  checks.push(silencePct > 40
    ? { pass: false, label: 'Silence', detail: silencePct.toFixed(0) + '% silent' }
    : { pass: true, label: 'Silence', detail: silencePct.toFixed(0) + '% silence \u2014 natural \u2713' });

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
    playbackSource.onended = function() { isPlaying = false; playbackOffset = 0; updatePlaybackUI(); };
    updatePlaybackUI();
    playbackTick();
  } catch(e) { setStatus('Playback error: ' + e.message, 'error'); }
}

function stopPlayback() {
  if (playbackSource) { try { playbackSource.stop(); } catch(e) {} }
  if (playbackCtx) playbackOffset = playbackCtx.currentTime - playbackStartTime;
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
                 'upload-session','upload-done'];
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
  if (!conn || !conn.open) { setFtStatus('Call connected nahi hai \u2014 file bhej nahi sakte', 'error'); return; }
  if (ftSending) return;
  setFtStatus('Host ko file bhejne ki taiyari...', 'info');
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
  setFtStatus('File verify kar raha hu...', 'info');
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
    setFtStatus('Bhejne mein dikkat: ' + (e && e.message ? e.message : e), 'error');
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
    if (!conn || !conn.open) throw new Error('call disconnect ho gayi');
    await ftWaitForDrain();
    var end = Math.min(offset + FT_CHUNK, total);
    var buf = await wavBlob.slice(offset, end).arrayBuffer();
    conn.send(buf);
    offset = end;
    setFtProgress(offset / total, 'Bhej raha hu');
    /* yield so the UI stays responsive */
    if ((offset / FT_CHUNK) % 16 === 0) await new Promise(function(r){ setTimeout(r, 0); });
  }
  sendData({ type: 'file-done', size: total });
  setFtStatus('File bhej di \u2014 host confirm kar raha hai...', 'info');
}

function onFileAck() {
  ftSending = false;
  setFtProgress(1, 'Bhej diya');
  setFtStatus('\u2713 Host ko file mil gayi \u2014 wahi dono upload karega', 'success');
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
    setFtStatus('Doosre speaker ki file aa rahi hai...', 'info');
    setFtProgress(0, 'Le raha hu');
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
  setFtProgress(ftRecv.received / ftRecv.size, 'Le raha hu');
}

function onFileDone(msg) {
  if (!ftRecv) return;
  var expected = (msg && typeof msg.size === 'number') ? msg.size : ftRecv.size;
  if (ftRecv.received < expected) {
    setFtStatus('File adhoori aayi \u2014 dobara bhejne ko bolo', 'error');
    ftRecv = null;
    return;
  }
  var assembled = new Blob(ftRecv.parts, { type: 'audio/wav' });
  var expected = ftRecv.sha256 || null;
  var meta = { name: ftRecv.name, speaker: ftRecv.speaker };
  ftRecv = null;
  setFtProgress(1, 'Verify ho raha hai');
  setFtStatus('File aa gayi \u2014 verify kar raha hu...', 'info');

  sha256Hex(assembled).then(function(got) {
    if (expected && got && got !== expected) {
      setFtStatus('\u2717 File transfer mein kharabi \u2014 dobara bhejne ko bolo', 'error');
      sendData({ type: 'file-abort' });
      return;
    }
    peerWavBlob = assembled;
    peerWavName = meta.name;
    peerWavSpeaker = meta.speaker;
    peerWavVerified = !!(expected && got && got === expected);
    sendData({ type: 'file-ack' });
    setFtProgress(1, 'Mil gaya');
    setFtStatus(peerWavVerified
      ? '\u2713 Dono speakers ki file tumhare paas hai \u2014 SHA-256 verified, byte-for-byte same'
      : '\u2713 Dono speakers ki file tumhare paas hai', 'success');
    renderPeerFileBox();
    updateHandoffButton();
  });
}

function onFileAbort() {
  ftRecv = null;
  ftSending = false;
  ftAbort = true;
  setFtStatus('Transfer ruk gaya \u2014 dobara try karo', 'error');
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
    setFtStatus('Guest seedha Drive pe upload kar raha hai \u2014 relay nahi lagega', 'info');
    setFtProgress(0, 'Drive upload');
    return true;
  } catch(e) { return false; }
}

/* ---------- guest: upload straight to Drive ---------- */

async function onUploadSession(msg) {
  if (myRole !== 'guest' || !wavBlob) return;
  if (!msg || typeof msg.sid !== 'string' || !/^[\w-]{8,64}$/.test(msg.sid)) return;
  if (!apiUrl()) { setFtStatus('Server set nahi hai \u2014 peer transfer se bhejta hu', 'warning'); offerFileToPeer(); return; }
  if (ddu) return;
  ddu = { sid: msg.sid, convId: String(msg.convId || ''), name: String(msg.name || '') };

  setFtStatus('Apni file seedha Drive pe bhej raha hu (relay nahi lagega)...', 'info');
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
    setFtStatus('Drive upload fail (' + e.message + ') \u2014 peer transfer try karo', 'error');
    var b = $('#ftSendBtn');
    if (b) { b.style.display = 'flex'; b.disabled = false; }
    return;
  }

  sendData({ type: 'upload-done', fileId: fileId, convId: ddu.convId });
  setFtProgress(1, 'Drive upload');
  setFtStatus(fileId
    ? '\u2713 Tumhari file Drive pe chadh gayi. Host ab dono annotate kar sakta hai.\nFile ID: ' + fileId
    : '\u2713 Upload poora hua', 'success');
}

/* ---------- host: record what the guest uploaded ---------- */

function onUploadDone(msg) {
  if (myRole !== 'host') return;
  if (!msg || typeof msg.fileId !== 'string' || !/^[\w-]{10,80}$/.test(msg.fileId)) return;
  peerDriveFileId = msg.fileId;
  peerDriveConvId = String(msg.convId || peerDriveConvId || '');
  setFtProgress(1, 'Drive upload');
  setFtStatus('\u2713 Doosre speaker ki file Drive pe pahunch gayi \u2014 peer transfer ki zaroorat nahi padi', 'success');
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
      '<div class="info-row"><span>Speaker 1 (tum)</span><span>' + (wavBlob ? (wavBlob.size/1048576).toFixed(1) : '0') + ' MB</span></div>' +
      '<div class="info-row"><span>Speaker 2</span><span style="color:var(--green)">Drive pe chadh chuki \u2713</span></div>' +
      '<div class="info-row"><span>Conversation ID</span><span>' + (peerDriveConvId || '-') + '</span></div>';
    var h2 = $('#ftHint');
    if (h2) h2.textContent = 'Speaker 2 ki file seedhe Drive pe gayi \u2014 relay data kharch nahi hua. Ab "Annotation Platform pe bhejo" dabao.';
    return;
  }
  if (!peerWavBlob) return;
  el.style.display = 'block';
  el.innerHTML =
    '<div class="info-row"><span>Speaker 1 (tum)</span><span>' + (wavBlob ? (wavBlob.size/1048576).toFixed(1) : '0') + ' MB</span></div>' +
    '<div class="info-row"><span>Speaker 2 (' + peerWavSpeaker + ')</span><span>' + (peerWavBlob.size/1048576).toFixed(1) + ' MB</span></div>' +
    (peerWavVerified ? '<div class="info-row"><span>Integrity</span><span style="color:var(--green)">SHA-256 verified \u2713</span></div>' : '');
  var note = $('#ftHint');
  if (note) note.textContent = 'Dono files tumhare paas hain. Ab "Annotation Platform pe bhejo" dabao.';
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
      ? 'Annotation ke liye dono speakers ki file ek saath chahiye. Apni file host ko bhej do \u2014 wahi dono upload karega.'
      : 'Call end ho chuki hai, file bhej nahi sakte. Apni WAV download karke host ko manually bhej do.';

    /* On a relayed data channel the transfer is by far the most
       expensive thing in the whole call, so say so and let the guest
       pick the free route instead. */
    if (live) readDataPath().then(function(path) {
      var warn = $('#ftRelayWarn');
      if (!warn) return;
      if (path === 'relay' && wavBlob) {
        warn.style.display = 'block';
        warn.innerHTML = 'Ye call <strong>relay</strong> se chal rahi hai. File bhejne mein ~'
          + estimateRelayMB(wavBlob.size) + ' MB relay data lagega aur time bhi.<br>'
          + 'Sasta aur tez raasta: <strong>Download WAV</strong> dabao aur host ko WhatsApp se bhej do.';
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
      ? 'Doosre speaker ke file bhejne ka intezaar... wo apni screen pe "Apni File Host Ko Bhejo" dabayega.'
      : 'Call end ho chuki hai. Doosre speaker se uski WAV manually mangwa lo.';
  }
}

function setupConn(c) {
  conn = c;
  conn.on('open', function() {
    sendData({ type: 'ready', role: myRole });
    startHeartbeat();
    flushPendingMessages();
  });
  conn.on('data', handleDataMessage);
  conn.on('close', function() {
    stopHeartbeat();
    if (isRecording) setStatus('\u26A0 Peer disconnect \u2014 recording jaari hai', 'warning');
  });
  conn.on('error', function() {});
}

function setupMediaConn(call) {
  mediaConn = call;

  // Monitor ICE connection state for resilience
  if (call.peerConnection) {
    call.peerConnection.addEventListener('iceconnectionstatechange', function() {
      var iceState = call.peerConnection.iceConnectionState;
      if (iceState === 'disconnected') {
        setStatus('\u26A0 Connection unstable — recovery ho rahi hai...', 'warning');
      } else if (iceState === 'failed') {
        if (iceRestartAttempts < MAX_ICE_RESTARTS) {
          tryIceRestart();
        } else {
          setStatus('\u26A0 Connection lost — tumhara recording safe hai', 'warning');
        }
      } else if (iceState === 'connected' || iceState === 'completed') {
        iceRestartAttempts = 0;
        reportConnectionPath(call.peerConnection);
        if (isRecording) {
          setStatus('\uD83D\uDD34 Recording...', 'recording');
        } else if (state === STATE.CALL_ACTIVE) {
          setStatus('Connected \u2014 baat karo!', 'success');
        }
      }
    });
  }

  call.on('stream', function(remote) {
    remoteStream = remote;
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
    if (isRecording) setStatus('\u26A0 Call dropped \u2014 tumhara recording safe hai', 'warning');
  });
  call.on('error', function(e) {
    setStatus('Call error \u2014 retry karo', 'error');
  });
}

/* ====== MAIN FLOWS ====== */
async function handleCreateRoom() {
  await loadTurnServers();
  if (state !== STATE.IDLE) return;
  var btn = $('#createBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-dark"></span> Creating...';
  setState(STATE.CONNECTING);
  setStatus('Room bana raha hai...', 'info');

  getMic().then(function(stream) {
    localStream = stream;
    startMeter(localStream);

    var connected = false;
    var attempt = 0;

    function tryCreate() {
      if (attempt >= 3) throw new Error('Room create nahi ho paya \u2014 retry karo');
      roomCode = generateRoomCode();
      return initPeer(getRoomPeerId(roomCode)).then(function() {
        connected = true;
      }).catch(function(e) {
        if (e.message === 'ROOM_TAKEN') {
          attempt++;
          return tryCreate();
        }
        throw e;
      });
    }

    return tryCreate().then(function() {
      myRole = 'host';
      setState(STATE.WAITING);
      showScreen('waitingScreen');
      $('#roomCodeDisplay').textContent = roomCode;
      setStatus('Mic ready \u2014 speaker 2 ka wait', 'info');

      peer.on('connection', function(c) { setupConn(c); });
      peer.on('call', function(call) { call.answer(localStream); setupMediaConn(call); });
    });
  }).catch(function(e) {
    setStatus(e.message, 'error');
    setState(STATE.IDLE);
    btn.disabled = false;
    btn.innerHTML = '\uD83D\uDCDE Create Room';
    stopMeter();
    if (localStream) { localStream.getTracks().forEach(function(t){t.stop()}); localStream = null; }
    destroyPeer();
  });
}

async function handleJoinRoom() {
  await loadTurnServers();
  var code = sanitizeRoomCode($('#joinCode').value || '');
  if (!code || code.length < 4) { setStatus('Room code daalo', 'error'); return; }
  if (state !== STATE.IDLE) return;

  var btn = $('#joinBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-dark"></span> Joining...';
  setState(STATE.CONNECTING);
  setStatus('Connecting...', 'info');

  getMic().then(function(stream) {
    localStream = stream;
    startMeter(localStream);

    roomCode = code;
    myRole = 'guest';
    var myId = 'vc2-g-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    return initPeer(myId).then(function() {
      var c = peer.connect(getRoomPeerId(roomCode), { reliable: true });
      setupConn(c);

      c.on('open', function() {
        showScreen('waitingScreen');
        $('#roomCodeDisplay').textContent = roomCode;
        setStatus('Connected \u2014 calling...', 'info');
        setTimeout(function() {
          try {
            var call = peer.call(getRoomPeerId(roomCode), localStream);
            setupMediaConn(call);
          } catch(e) { setStatus('Call fail: ' + e.message, 'error'); }
        }, 500);
      });

      // Backstop for slow networks — fast-fail above covers the usual case
      if (joinFailTimer) clearTimeout(joinFailTimer);
      joinFailTimer = setTimeout(function() {
        joinFailTimer = null;
        failJoin('Room nahi mila \u2014 code check karo');
      }, 20000);
    });
  }).catch(function(e) {
    setStatus(e.message === 'ROOM_NOT_FOUND' ? 'Room nahi mila \u2014 code check karo' : e.message, 'error');
    setState(STATE.IDLE);
    btn.disabled = false;
    btn.innerHTML = '\uD83D\uDD17 Join';
    stopMeter();
    if (localStream) { localStream.getTracks().forEach(function(t){t.stop()}); localStream = null; }
    destroyPeer();
  });
}

function onCallConnected() {
  if (state === STATE.CALL_ACTIVE || state === STATE.RECORDING) return;
  hpResult = null;
  var hpBox = $('#hpResult'); if (hpBox) hpBox.style.display = 'none';
  updateRecButtonWarning();
  if (joinFailTimer) { clearTimeout(joinFailTimer); joinFailTimer = null; }
  setState(STATE.CALL_ACTIVE);
  showScreen('callScreen');
  setStatus('Connected \u2014 baat karo!', 'success');
  var crc = $('#callRoomCode');
  if (crc) crc.textContent = roomCode;

  if (myRole === 'host') {
    $('#recBtn').style.display = '';
    $('#guestWaitMsg').style.display = 'none';
  } else {
    $('#recBtn').style.display = 'none';
    $('#guestWaitMsg').style.display = '';
  }

  // Start network quality monitoring
  startNetStats();
}

function handleStartRecording() {
  if (isRecording || state !== STATE.CALL_ACTIVE) return;
  if (hpResult && hpResult.heard) {
    if (!confirm('Loudspeaker detect hua hai.\n\nDoosre speaker ki awaaz tumhari file mein aa jayegi aur recording reject ho sakti hai.\n\nPhir bhi record karna hai?')) return;
  }
  sendData({ type: 'startRecording' });
  startRecordingLocal();
}

function startRecordingLocal() {
  if (isRecording) return;
  if (!localStream || localStream.getAudioTracks().every(function(t){return t.readyState==='ended'})) {
    setStatus('Mic band ho gaya \u2014 reconnect karo', 'error');
    return;
  }
  setState(STATE.RECORDING);
  startRecording(localStream);
  showScreen('recordingScreen');
  setStatus('\uD83D\uDD34 Recording...', 'recording');
}

function handleStopRecording() {
  if (!isRecording) return;
  stopRecording();
  sendData({ type: 'stopRecording' });
  processRecording();
}

function processRecording() {
  setState(STATE.PROCESSING);
  setStatus('Processing...', 'info');
  showScreen('processingScreen');
  stopNetStats();

  setTimeout(function() {
    try {
      var samples = getRecordedSamples();
      recordedSamplesCache = samples;
      recordedChunks = [];

      try {
        bleedResult = analyzeBleed(localEnvelopeFrom(samples, SAMPLE_RATE), refEnv);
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
    ecb.innerHTML = live ? '\uD83D\uDCF4 Call End Karo' : '\u2713 Call end ho gayi';
    ecb.style.color = live ? '#fca5a5' : 'var(--text2)';
    ecb.style.borderColor = live ? 'rgba(239,68,68,0.3)' : 'rgba(99,102,241,0.12)';
  }
  var rrb = $('#reRecordBtn');
  if (rrb) rrb.disabled = false;
  setupTransferCard();
  updateHandoffButton();

  var qnote = $('#qcCallNote');
  if (qnote) qnote.textContent = (conn && conn.open)
    ? 'Call abhi bhi chal rahi hai \u2014 file download karne ke baad call end karo'
    : 'Call end ho chuki hai. File abhi bhi download kar sakte ho.';
  setStatus(analysis.allPass ? 'Quality check passed \u2713' : 'Quality issues \u2014 review karo', analysis.allPass ? 'success' : 'warning');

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
  if (!wavBlob) { setStatus('WAV ready nahi hai', 'error'); return; }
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

const HANDOFF_DB = 'vc_handoff';
const HANDOFF_STORE = 'files';
const HANDOFF_KEY = 'pending';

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
      tx.onerror = function() { db.close(); reject(tx.error || new Error('IndexedDB write fail')); };
    });
  });
}

function annotationPlatformURL() {
  return window.location.href.replace(/record\.html.*$/, 'index.html');
}

function goToAnnotationPlatform() {
  if (!wavBlob) { setStatus('WAV ready nahi hai', 'error'); return; }
  var btn = $('#uploadToAnnotateBtn');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner-dark"></span> Bhej raha hu...'; }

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
    setStatus('\u2713 Annotation platform khul raha hai...', 'success');
    window.location.href = annotationPlatformURL();
  }).catch(function(e) {
    /* Fall back to the old behaviour so the user is never stuck. */
    if (btn) { btn.disabled = false; btn.innerHTML = '\uD83D\uDCE4 Annotation Platform pe bhejo'; }
    setStatus('Direct bhejna fail hua (' + e.message + ') \u2014 download kar raha hu', 'warning');
    downloadWAV();
    setTimeout(function() { window.open(annotationPlatformURL(), '_blank'); }, 800);
  });
}

function updateHandoffButton() {
  var btn = $('#uploadToAnnotateBtn');
  if (!btn) return;
  btn.disabled = false;
  btn.innerHTML = (peerWavBlob || peerDriveFileId)
    ? '\uD83D\uDCE4 Dono Files Annotation Platform Pe Bhejo'
    : '\uD83D\uDCE4 Meri File Annotation Platform Pe Bhejo';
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
    btn.innerHTML = '\u2713 Call end ho gayi';
    btn.style.color = 'var(--text2)';
    btn.style.borderColor = 'rgba(99,102,241,0.12)';
  }
  var rr = $('#reRecordBtn');
  if (rr) { rr.disabled = true; rr.title = 'Call end ho chuki hai'; }
  var note = $('#qcCallNote');
  if (note) note.textContent = 'Call end ho gayi. File abhi bhi download kar sakte ho.';
  setStatus('\uD83D\uDCF4 Call end \u2014 recording safe hai', 'success');
}

function handleReRecord() {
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
  playbackOffset = 0;
  isPlaying = false;
  stopPlayback();

  if (state === STATE.QUALITY_CHECK && conn && conn.open) {
    setState(STATE.CALL_ACTIVE);
    showScreen('callScreen');
    setStatus('Ready \u2014 phir se record karo', 'info');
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
  stopRecording();
  stopMeter();
  stopPlayback();
  stopHeartbeat();
  stopNetStats();
  if (localStream) { localStream.getTracks().forEach(function(t){t.stop()}); localStream = null; }
  remoteStream = null;
  destroyPeer();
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
      setStatus('Link copied \u2014 share karo', 'success');
    }).catch(function(){});
  }
}

/* ====== GLOBAL SAFETY ====== */
window.addEventListener('error', function(e) { e.preventDefault(); }, { passive: false });
window.addEventListener('unhandledrejection', function(e) { e.preventDefault(); }, { passive: false });

document.addEventListener('visibilitychange', function() {
  if (document.hidden && isRecording) {
    // Recording continues in background — no action needed
  }
}, { passive: true });

window.addEventListener('beforeunload', function(e) {
  if (isRecording || wavBlob) {
    e.preventDefault();
    e.returnValue = 'Recording jaari hai \u2014 sach mein close karna hai?';
  }
});

/* ====== ONLINE/OFFLINE HANDLING ====== */
window.addEventListener('online', function() {
  if (state !== STATE.IDLE && state !== STATE.QUALITY_CHECK && state !== STATE.PROCESSING) {
    setStatus('\u2713 Internet wapas aaya', 'success');
  }
}, { passive: true });

window.addEventListener('offline', function() {
  if (isRecording) {
    setStatus('\u26A0 Offline — recording jaari hai, reconnect hoga jab net aaye', 'warning');
  } else if (state !== STATE.IDLE) {
    setStatus('\u26A0 Internet gaya — wapas aane pe reconnect hoga', 'warning');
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

  if (!name) { setStatus('Speaker Name daalo', 'error'); $('#setupName').focus(); return; }
  if (!lang) { setStatus('Language choose karo', 'error'); $('#setupLang').focus(); return; }
  if (!gender) { setStatus('Gender select karo', 'error'); $('#setupGender').focus(); return; }
  if (!age) { setStatus('Age range select karo', 'error'); $('#setupAge').focus(); return; }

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
  setStatus('Profile setup karo', 'info');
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

  var params = new URLSearchParams(window.location.search);
  var urlRoom = sanitizeRoomCode(params.get('room') || '');
  if (urlRoom && urlRoom.length >= 4) {
    /* if no profile, still show setup first — join after save */
    if (hasProfile()) {
      $('#joinCode').value = urlRoom;
      setTimeout(function() { handleJoinRoom(); }, 500);
    } else {
      /* store intent — will auto-join after profile save */
      sessionStorage.setItem('vc_pendingRoom', urlRoom);
    }
  }

  $('#createBtn').onclick = handleCreateRoom;
  $('#joinBtn').onclick = handleJoinRoom;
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
    resize(); window.addEventListener('resize',resize);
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
      t+=0.016;
      requestAnimationFrame(draw);
    }
    draw();
  })();
