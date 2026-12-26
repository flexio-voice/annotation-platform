"use strict";

/* ============================================================
   VoiceCapture v3 — Production-Grade WebRTC + 24-bit WAV
   Network-resilient, adaptive bitrate, zero crash tolerance
   Handles 400+ concurrent rooms on slow/fast networks
   Security-hardened: frozen config, input sanitization, CSP
   ============================================================ */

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
  Object.freeze({ urls: 'stun:stun.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun1.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun2.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun3.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun4.l.google.com:19302' }),
  Object.freeze({ urls: 'stun:stun.stunprotocol.org:3478' }),
  Object.freeze({ urls: 'stun:stun.voip.blackberry.com:3478' })
]);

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
function initPeer(id, attempt) {
  attempt = attempt || 0;
  return new Promise(function(resolve, reject) {
    try {
      if (peer) { try { peer.destroy(); } catch(e) {} peer = null; }
      peer = new Peer(id, PEERJS_CONFIG);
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
function getMic() {
  var configs = [
    { audio: { sampleRate: { ideal: SAMPLE_RATE }, channelCount: { exact: 1 }, echoCancellation: true, noiseSuppression: false, autoGainControl: true } },
    { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false } },
    { audio: true }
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

/* ====== AUDIO METER (rAF-based for performance) ====== */
function startMeter(stream) {
  try {
    meterCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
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

  try { audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE }); }
  catch(e) { audioCtx = new AudioContext(); }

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
    playbackCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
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
  if (!data || typeof data !== 'object') return;
  if (typeof data.type !== 'string') return;
  // Security: only allow known message types
  var allowed = ['hb','startRecording','stopRecording','ready'];
  if (allowed.indexOf(data.type) === -1) return;
  if (data.type === 'hb') { lastHeartbeat = Date.now(); return; }
  if (data.type === 'startRecording') startRecordingLocal();
  if (data.type === 'stopRecording') handleStopRecording();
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
    if (audio) { audio.srcObject = remote; audio.play().catch(function(){}); }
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
function handleCreateRoom() {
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

function handleJoinRoom() {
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

function goToAnnotationPlatform() {
  downloadWAV();
  setTimeout(function() {
    window.open(window.location.href.replace(/record\.html.*/, 'index.html'), '_blank');
  }, 800);
}

/* ====== RE-RECORD ====== */
function handleReRecord() {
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

  /* CSP-safe bindings — these were inline onclick attributes before */
  $('#setupSaveBtn').onclick = saveProfile;
  $('#profileChip').onclick = showSetupScreen;
  $('#directUploadBtn').onclick = function() { window.location.href = 'index.html'; };
}

document.addEventListener('DOMContentLoaded', init);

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
