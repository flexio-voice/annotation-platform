"use strict";

/* ============================================================
   VoiceCapture — WebRTC Calling + 24-bit/48kHz WAV Recording
   For Conversational Audio Collection Platform
   ============================================================ */

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

/* ====== CONFIG ====== */
const SAMPLE_RATE = 48000;
const BIT_DEPTH = 24;
const MIN_DURATION = 180; // 3 min
const MAX_DURATION = 360; // 5 min
const PEERJS_CONFIG = {
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' }
    ]
  }
};

/* ====== STATE ====== */
let peer = null;
let conn = null;        // data connection for signaling
let mediaConn = null;   // media call connection
let localStream = null;
let remoteStream = null;
let audioCtx = null;
let recorder = null;    // ScriptProcessorNode
let recordedChunks = [];
let isRecording = false;
let recordingStartTime = 0;
let timerInterval = null;
let meterInterval = null;
let analyser = null;
let myRole = null;      // 'host' or 'guest'
let roomCode = '';
let callConnected = false;
let wavBlob = null;     // final WAV after recording

/* ====== ROOM CODE ====== */
function generateRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function getRoomPeerId(code) {
  return 'voicecapture-room-' + code;
}

/* ====== PEER SETUP ====== */
function initPeer(id) {
  return new Promise((resolve, reject) => {
    peer = new Peer(id, PEERJS_CONFIG);
    peer.on('open', () => resolve(peer));
    peer.on('error', err => {
      if (err.type === 'unavailable-id') {
        reject(new Error('ROOM_TAKEN'));
      } else if (err.type === 'peer-unavailable') {
        reject(new Error('ROOM_NOT_FOUND'));
      } else {
        reject(err);
      }
    });
    setTimeout(() => reject(new Error('Connection timeout — check internet')), 15000);
  });
}

function destroyPeer() {
  if (peer) { try { peer.destroy(); } catch(e) {} peer = null; }
  conn = null;
  mediaConn = null;
  callConnected = false;
}

/* ====== MIC ACCESS ====== */
async function getMic() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        sampleRate: SAMPLE_RATE,
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: false,  // RAW recording for annotation
        autoGainControl: true
      }
    });
    return stream;
  } catch(e) {
    if (e.name === 'NotAllowedError') throw new Error('Mic permission denied — Chrome settings mein allow karo');
    if (e.name === 'NotFoundError') throw new Error('Mic nahi mila — headset connect karo');
    throw new Error('Mic error: ' + e.message);
  }
}

/* ====== AUDIO METER ====== */
function startMeter(stream) {
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  const src = ctx.createMediaStreamSource(stream);
  src.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);
  const bar = $('#levelBar');
  const val = $('#levelVal');

  meterInterval = setInterval(() => {
    analyser.getByteFrequencyData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i];
    const avg = sum / data.length;
    const pct = Math.min(100, (avg / 128) * 100);
    const color = pct > 80 ? '#ef4444' : pct > 50 ? '#f59e0b' : '#22c55e';
    // Update all level bars (waiting, call, recording screens)
    $$('.level-bar').forEach(b => { b.style.width = pct + '%'; b.style.background = color; });
    $$('[id^="levelVal"]').forEach(v => { v.textContent = Math.round(pct) + '%'; });
  }, 50);
}

function stopMeter() {
  if (meterInterval) { clearInterval(meterInterval); meterInterval = null; }
}

/* ====== 24-BIT WAV RECORDING ====== */
function startRecording(stream) {
  recordedChunks = [];
  audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const source = audioCtx.createMediaStreamSource(stream);

  // ScriptProcessorNode for raw PCM capture
  const bufSize = 4096;
  recorder = audioCtx.createScriptProcessor(bufSize, 1, 1);

  recorder.onaudioprocess = (e) => {
    if (!isRecording) return;
    const input = e.inputBuffer.getChannelData(0);
    // Store as Float32Array copy
    recordedChunks.push(new Float32Array(input));
  };

  source.connect(recorder);
  recorder.connect(audioCtx.destination); // needed for ScriptProcessor to fire

  isRecording = true;
  recordingStartTime = Date.now();
  startTimer();
}

function stopRecording() {
  isRecording = false;
  stopTimer();
  if (recorder) { try { recorder.disconnect(); } catch(e) {} recorder = null; }
  if (audioCtx) { try { audioCtx.close(); } catch(e) {} audioCtx = null; }
}

/* ====== FLOAT32 → 24-BIT WAV ====== */
function encodeWAV24(samples, sampleRate) {
  const numSamples = samples.length;
  const bytesPerSample = 3; // 24-bit = 3 bytes
  const dataSize = numSamples * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // RIFF header
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(view, 8, 'WAVE');

  // fmt chunk
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);           // chunk size
  view.setUint16(20, 1, true);            // PCM format
  view.setUint16(22, 1, true);            // mono
  view.setUint32(24, sampleRate, true);    // sample rate
  view.setUint32(28, sampleRate * bytesPerSample, true); // byte rate
  view.setUint16(32, bytesPerSample, true); // block align
  view.setUint16(34, 24, true);           // bits per sample

  // data chunk
  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  // Write 24-bit samples
  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    // Clamp to [-1, 1]
    let s = Math.max(-1, Math.min(1, samples[i]));
    // Scale to 24-bit signed integer range (-8388608 to 8388607)
    let val = s < 0 ? s * 8388608 : s * 8388607;
    val = Math.round(val);
    // Write 3 bytes little-endian
    view.setUint8(offset,     val & 0xFF);
    view.setUint8(offset + 1, (val >> 8) & 0xFF);
    view.setUint8(offset + 2, (val >> 16) & 0xFF);
    offset += 3;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function getRecordedSamples() {
  // Merge all chunks into one Float32Array
  let totalLength = 0;
  for (const chunk of recordedChunks) totalLength += chunk.length;
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of recordedChunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/* ====== TIMER ====== */
function startTimer() {
  updateTimer();
  timerInterval = setInterval(updateTimer, 100);
}

function stopTimer() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
}

function updateTimer() {
  const elapsed = (Date.now() - recordingStartTime) / 1000;
  const min = Math.floor(elapsed / 60);
  const sec = Math.floor(elapsed % 60);
  const ms = Math.floor((elapsed % 1) * 10);
  const display = `${min}:${String(sec).padStart(2,'0')}.${ms}`;
  const el = $('#recTimer');
  if (el) el.textContent = display;

  // Duration bar
  const pct = Math.min(100, (elapsed / MAX_DURATION) * 100);
  const bar = $('#durationBar');
  if (bar) {
    bar.style.width = pct + '%';
    if (elapsed >= MIN_DURATION && elapsed <= MAX_DURATION) {
      bar.style.background = '#22c55e'; // green — good range
    } else if (elapsed > MAX_DURATION) {
      bar.style.background = '#ef4444'; // red — too long
    } else {
      bar.style.background = '#3b82f6'; // blue — still recording
    }
  }

  // Duration text
  const durText = $('#durationText');
  if (durText) {
    if (elapsed < MIN_DURATION) {
      const remaining = Math.ceil(MIN_DURATION - elapsed);
      durText.textContent = `Minimum ${remaining}s aur record karo`;
      durText.style.color = '#64748b';
    } else if (elapsed <= MAX_DURATION) {
      durText.textContent = '✓ Duration sahi hai — jab chaho stop karo';
      durText.style.color = '#16a34a';
    } else {
      durText.textContent = '⚠ 5 minute se zyada ho gaya — stop karo';
      durText.style.color = '#dc2626';
    }
  }

  // Auto-stop at 6 minutes (safety)
  if (elapsed >= 390) {
    handleStopRecording();
  }
}

/* ====== QUALITY CHECK ====== */
function analyzeRecording(samples, sampleRate) {
  const duration = samples.length / sampleRate;

  // Peak level
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;

  // RMS level
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
  const rms = Math.sqrt(sumSq / samples.length);
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;

  // Clipping detection (samples at ±1.0)
  let clipCount = 0;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) >= 0.99) clipCount++;
  }
  const clipPct = (clipCount / samples.length) * 100;

  // Silence detection (RMS of windows)
  const windowSize = sampleRate; // 1 second windows
  let silentWindows = 0;
  let totalWindows = 0;
  for (let i = 0; i < samples.length; i += windowSize) {
    const end = Math.min(i + windowSize, samples.length);
    let wSum = 0;
    for (let j = i; j < end; j++) wSum += samples[j] * samples[j];
    const wRms = Math.sqrt(wSum / (end - i));
    totalWindows++;
    if (wRms < 0.005) silentWindows++; // very quiet
  }
  const silencePct = totalWindows > 0 ? (silentWindows / totalWindows) * 100 : 0;

  // Quality checks
  const checks = [];

  // Duration
  if (duration >= MIN_DURATION && duration <= MAX_DURATION) {
    checks.push({ pass: true, label: 'Duration', detail: `${duration.toFixed(1)}s (3-5 min range mein hai)` });
  } else if (duration < MIN_DURATION) {
    checks.push({ pass: false, label: 'Duration', detail: `${duration.toFixed(1)}s — minimum 3 min chahiye` });
  } else {
    checks.push({ pass: false, label: 'Duration', detail: `${duration.toFixed(1)}s — maximum 5 min allowed` });
  }

  // Format
  checks.push({ pass: true, label: 'Format', detail: `WAV, ${BIT_DEPTH}-bit, ${SAMPLE_RATE/1000}kHz, Mono` });

  // Peak level
  if (peakDb > -3) {
    checks.push({ pass: false, label: 'Peak Level', detail: `${peakDb.toFixed(1)} dB — clipping risk! Mic se door baitho` });
  } else if (peakDb < -30) {
    checks.push({ pass: false, label: 'Peak Level', detail: `${peakDb.toFixed(1)} dB — bahut dhimi awaaz, mic ke paas aao` });
  } else {
    checks.push({ pass: true, label: 'Peak Level', detail: `${peakDb.toFixed(1)} dB — level achha hai` });
  }

  // Clipping
  if (clipPct > 0.1) {
    checks.push({ pass: false, label: 'Clipping', detail: `${clipPct.toFixed(2)}% samples clipped — audio distort hoga` });
  } else {
    checks.push({ pass: true, label: 'Clipping', detail: 'No clipping detected' });
  }

  // Silence
  if (silencePct > 40) {
    checks.push({ pass: false, label: 'Silence', detail: `${silencePct.toFixed(0)}% silence — kya mic kaam kar raha hai?` });
  } else {
    checks.push({ pass: true, label: 'Silence', detail: `${silencePct.toFixed(0)}% silence — conversation natural lag raha hai` });
  }

  const allPass = checks.every(c => c.pass);
  return { duration, peakDb, rmsDb, clipPct, silencePct, checks, allPass };
}

/* ====== WAVEFORM DRAWING ====== */
function drawWaveform(canvas, samples, sampleRate) {
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  ctx.scale(dpr, dpr);

  // Background
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, w, h);

  // Center line
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  // Waveform
  const step = Math.ceil(samples.length / w);
  ctx.strokeStyle = '#3b82f6';
  ctx.lineWidth = 1;
  ctx.beginPath();

  for (let i = 0; i < w; i++) {
    let min = 1, max = -1;
    const start = i * step;
    const end = Math.min(start + step, samples.length);
    for (let j = start; j < end; j++) {
      if (samples[j] < min) min = samples[j];
      if (samples[j] > max) max = samples[j];
    }
    const y1 = ((1 - max) / 2) * h;
    const y2 = ((1 - min) / 2) * h;
    ctx.moveTo(i, y1);
    ctx.lineTo(i, y2);
  }
  ctx.stroke();

  // Time markers
  const duration = samples.length / sampleRate;
  ctx.fillStyle = '#64748b';
  ctx.font = '11px system-ui';
  for (let t = 0; t <= duration; t += 30) {
    const x = (t / duration) * w;
    ctx.fillText(`${Math.floor(t/60)}:${String(Math.floor(t%60)).padStart(2,'0')}`, x + 2, h - 4);
    ctx.strokeStyle = '#1e293b';
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
}

/* ====== PLAYBACK ====== */
let playbackAudioCtx = null;
let playbackSource = null;
let playbackStartTime = 0;
let playbackOffset = 0;
let isPlaying = false;
let playbackRaf = null;

function playRecording(samples) {
  if (isPlaying) { stopPlayback(); return; }
  playbackAudioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const buffer = playbackAudioCtx.createBuffer(1, samples.length, SAMPLE_RATE);
  buffer.getChannelData(0).set(samples);
  playbackSource = playbackAudioCtx.createBufferSource();
  playbackSource.buffer = buffer;
  playbackSource.connect(playbackAudioCtx.destination);
  playbackSource.start(0, playbackOffset);
  playbackStartTime = playbackAudioCtx.currentTime - playbackOffset;
  isPlaying = true;
  playbackSource.onended = () => {
    isPlaying = false;
    playbackOffset = 0;
    updatePlaybackUI();
  };
  updatePlaybackUI();
  playbackTick();
}

function stopPlayback() {
  if (playbackSource) { try { playbackSource.stop(); } catch(e) {} }
  if (playbackAudioCtx) {
    playbackOffset = playbackAudioCtx.currentTime - playbackStartTime;
  }
  isPlaying = false;
  if (playbackRaf) { cancelAnimationFrame(playbackRaf); playbackRaf = null; }
  updatePlaybackUI();
}

function playbackTick() {
  if (!isPlaying) return;
  const time = playbackAudioCtx.currentTime - playbackStartTime;
  const el = $('#playbackTime');
  if (el) {
    const dur = recordedSamplesCache ? recordedSamplesCache.length / SAMPLE_RATE : 0;
    el.textContent = formatTime(time) + ' / ' + formatTime(dur);
  }
  // Playhead on waveform
  const canvas = $('#qcWaveform');
  if (canvas && recordedSamplesCache) {
    const dur = recordedSamplesCache.length / SAMPLE_RATE;
    const pct = time / dur;
    const ph = $('#playhead');
    if (ph) ph.style.left = (pct * 100) + '%';
  }
  playbackRaf = requestAnimationFrame(playbackTick);
}

function updatePlaybackUI() {
  const btn = $('#playbackBtn');
  if (btn) btn.textContent = isPlaying ? '⏸ Pause' : '▶ Play';
}

function formatTime(s) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

let recordedSamplesCache = null;

/* ====== UI STATE MANAGEMENT ====== */
function showScreen(id) {
  $$('.screen').forEach(s => s.style.display = 'none');
  const el = $('#' + id);
  if (el) el.style.display = '';
}

function setStatus(text, type = 'info') {
  const el = $('#status');
  if (!el) return;
  el.textContent = text;
  el.className = 'status status-' + type;
}

/* ====== MAIN FLOWS ====== */

// CREATE ROOM (Host)
async function handleCreateRoom() {
  const btn = $('#createBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-dark"></span> Creating...';
  setStatus('Room bana raha hai...', 'info');

  try {
    localStream = await getMic();
    startMeter(localStream);

    roomCode = generateRoomCode();
    await initPeer(getRoomPeerId(roomCode));
    myRole = 'host';

    // Show waiting screen
    showScreen('waitingScreen');
    $('#roomCodeDisplay').textContent = roomCode;
    setStatus('Mic ready — waiting for speaker 2', 'info');

    // Listen for incoming connections
    peer.on('connection', (c) => {
      conn = c;
      conn.on('open', () => {
        conn.send({ type: 'ready', role: 'host' });
      });
      conn.on('data', (data) => {
        if (data.type === 'ready') {
          // Guest is ready, make the call
          makeCall();
        }
        if (data.type === 'startRecording') {
          startRecordingLocal();
        }
        if (data.type === 'stopRecording') {
          handleStopRecording();
        }
      });
    });

    peer.on('call', (call) => {
      call.answer(localStream);
      mediaConn = call;
      call.on('stream', (remote) => {
        remoteStream = remote;
        playRemoteAudio(remote);
        onCallConnected();
      });
    });

  } catch(e) {
    if (e.message === 'ROOM_TAKEN') {
      // Try another code
      destroyPeer();
      btn.disabled = false;
      btn.innerHTML = '📞 Create Room';
      handleCreateRoom(); // retry with new code
      return;
    }
    setStatus(e.message, 'error');
    btn.disabled = false;
    btn.innerHTML = '📞 Create Room';
  }
}

// JOIN ROOM (Guest)
async function handleJoinRoom() {
  const code = $('#joinCode').value.trim();
  if (!code || code.length !== 4) {
    setStatus('4 digit room code daalo', 'error');
    return;
  }

  const btn = $('#joinBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner-dark"></span> Joining...';
  setStatus('Connecting...', 'info');

  try {
    localStream = await getMic();
    startMeter(localStream);

    roomCode = code;
    myRole = 'guest';
    const myId = 'voicecapture-guest-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
    await initPeer(myId);

    // Connect to host
    conn = peer.connect(getRoomPeerId(roomCode));
    conn.on('open', () => {
      conn.send({ type: 'ready', role: 'guest' });
      showScreen('waitingScreen');
      $('#roomCodeDisplay').textContent = roomCode;
      setStatus('Connected — calling...', 'info');
    });

    conn.on('data', (data) => {
      if (data.type === 'startRecording') {
        startRecordingLocal();
      }
      if (data.type === 'stopRecording') {
        handleStopRecording();
      }
    });

    conn.on('error', () => {
      setStatus('Connection failed — room code check karo', 'error');
      btn.disabled = false;
      btn.innerHTML = '🔗 Join Room';
    });

    // Make call to host
    setTimeout(() => {
      makeCall();
    }, 1000);

  } catch(e) {
    if (e.message === 'ROOM_NOT_FOUND') {
      setStatus('Room nahi mila — code check karo', 'error');
    } else {
      setStatus(e.message, 'error');
    }
    btn.disabled = false;
    btn.innerHTML = '🔗 Join Room';
  }
}

function makeCall() {
  if (!peer || !localStream) return;
  const targetId = myRole === 'guest' ? getRoomPeerId(roomCode) : null;

  if (myRole === 'guest' && targetId) {
    mediaConn = peer.call(targetId, localStream);
    mediaConn.on('stream', (remote) => {
      remoteStream = remote;
      playRemoteAudio(remote);
      onCallConnected();
    });
  }
}

function playRemoteAudio(stream) {
  const audio = $('#remoteAudio');
  if (audio) {
    audio.srcObject = stream;
    audio.play().catch(() => {});
  }
}

function onCallConnected() {
  callConnected = true;
  showScreen('callScreen');
  setStatus('Connected — baat karo!', 'success');
  const crc = $('#callRoomCode');
  if (crc) crc.textContent = roomCode;

  // Only host can start/stop recording
  if (myRole === 'host') {
    $('#recBtn').style.display = '';
  } else {
    $('#recBtn').style.display = 'none';
    $('#guestWaitMsg').style.display = '';
  }
}

// START RECORDING
function handleStartRecording() {
  if (isRecording) return;
  // Notify other peer
  if (conn) conn.send({ type: 'startRecording' });
  startRecordingLocal();
}

function startRecordingLocal() {
  if (isRecording) return;
  startRecording(localStream);
  showScreen('recordingScreen');
  setStatus('🔴 Recording...', 'recording');
}

// STOP RECORDING
function handleStopRecording() {
  if (!isRecording) return;
  stopRecording();
  // Notify other peer
  if (conn) conn.send({ type: 'stopRecording' });
  processRecording();
}

// PROCESS & SHOW QUALITY CHECK
function processRecording() {
  setStatus('Processing audio...', 'info');
  showScreen('processingScreen');

  setTimeout(() => {
    const samples = getRecordedSamples();
    recordedSamplesCache = samples;

    // Analyze
    const analysis = analyzeRecording(samples, SAMPLE_RATE);

    // Encode WAV
    wavBlob = encodeWAV24(samples, SAMPLE_RATE);

    // Show quality check screen
    showQualityCheck(analysis, samples);
  }, 100);
}

function showQualityCheck(analysis, samples) {
  showScreen('qualityScreen');
  setStatus('Quality check complete', analysis.allPass ? 'success' : 'warning');

  // Draw waveform
  const canvas = $('#qcWaveform');
  if (canvas) drawWaveform(canvas, samples, SAMPLE_RATE);

  // Show checks
  const checksEl = $('#qcChecks');
  if (checksEl) {
    checksEl.innerHTML = analysis.checks.map(c => `
      <div class="qc-item ${c.pass ? 'qc-pass' : 'qc-fail'}">
        <span class="qc-icon">${c.pass ? '✓' : '✗'}</span>
        <div>
          <div class="qc-label">${c.label}</div>
          <div class="qc-detail">${c.detail}</div>
        </div>
      </div>
    `).join('');
  }

  // File info
  const info = $('#fileInfo');
  if (info) {
    const sizeMB = (wavBlob.size / (1024 * 1024)).toFixed(1);
    info.innerHTML = `
      <div class="info-row"><span>File Size</span><span>${sizeMB} MB</span></div>
      <div class="info-row"><span>Format</span><span>WAV (Linear PCM)</span></div>
      <div class="info-row"><span>Sample Rate</span><span>${SAMPLE_RATE / 1000} kHz</span></div>
      <div class="info-row"><span>Bit Depth</span><span>${BIT_DEPTH}-bit</span></div>
      <div class="info-row"><span>Channels</span><span>Mono</span></div>
      <div class="info-row"><span>Duration</span><span>${formatTime(analysis.duration)}</span></div>
    `;
  }

  // Enable/disable upload button
  const uploadBtn = $('#uploadToAnnotateBtn');
  if (uploadBtn) {
    // Allow upload even if not all checks pass (user might want to override)
    uploadBtn.disabled = false;
  }

  playbackOffset = 0;
}

/* ====== DOWNLOAD WAV ====== */
function downloadWAV() {
  if (!wavBlob) return;
  const lang = localStorage.getItem('aap_userLang') || 'unknown';
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fname = `${lang}_${roomCode}_${myRole === 'host' ? 'spk1' : 'spk2'}_${ts}.wav`;
  const url = URL.createObjectURL(wavBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fname;
  a.click();
  URL.revokeObjectURL(url);
}

/* ====== UPLOAD TO ANNOTATION PLATFORM ====== */
function goToAnnotationPlatform() {
  if (!wavBlob) return;
  // Store WAV in sessionStorage as reference
  // Since WAV can be large, we'll open annotation platform with instructions
  downloadWAV();
  setStatus('WAV downloaded — ab annotation platform pe upload karo', 'success');

  // Open annotation platform
  setTimeout(() => {
    const base = window.location.href.replace(/record\.html.*/, '');
    window.open(base + 'index.html', '_blank');
  }, 1000);
}

/* ====== RE-RECORD ====== */
function handleReRecord() {
  wavBlob = null;
  recordedChunks = [];
  recordedSamplesCache = null;
  playbackOffset = 0;
  isPlaying = false;

  if (callConnected) {
    showScreen('callScreen');
    setStatus('Ready — phir se record karo', 'info');
  } else {
    showScreen('homeScreen');
    setStatus('', 'info');
    destroyPeer();
    stopMeter();
    if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  }
}

/* ====== DISCONNECT ====== */
function handleDisconnect() {
  stopRecording();
  stopMeter();
  stopPlayback();
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  destroyPeer();
  callConnected = false;
  showScreen('homeScreen');
  setStatus('Disconnected', 'info');
  $('#createBtn').disabled = false;
  $('#createBtn').innerHTML = '📞 Create Room';
  $('#joinBtn').disabled = false;
  $('#joinBtn').innerHTML = '🔗 Join Room';
}

/* ====== COPY ROOM CODE ====== */
function copyRoomCode() {
  navigator.clipboard.writeText(roomCode).then(() => {
    const btn = $('#copyCodeBtn');
    const orig = btn.textContent;
    btn.textContent = '✓ Copied!';
    setTimeout(() => btn.textContent = orig, 2000);
  });
}

/* ====== SHARE ROOM ====== */
function shareRoom() {
  const url = window.location.href.split('?')[0] + '?room=' + roomCode;
  const text = `Voice Recording ke liye join karo:\n\nRoom Code: ${roomCode}\nLink: ${url}`;

  if (navigator.share) {
    navigator.share({ title: 'Voice Recording Room', text: text, url: url }).catch(() => {});
  } else {
    navigator.clipboard.writeText(text).then(() => {
      setStatus('Link copied — WhatsApp pe bhej do', 'success');
    });
  }
}

/* ====== INIT ====== */
function init() {
  showScreen('homeScreen');

  // Check for room code in URL
  const params = new URLSearchParams(window.location.search);
  const urlRoom = params.get('room');
  if (urlRoom && urlRoom.length === 4) {
    $('#joinCode').value = urlRoom;
    // Auto-join after a beat
    setTimeout(() => handleJoinRoom(), 500);
  }

  // Event listeners
  $('#createBtn').onclick = handleCreateRoom;
  $('#joinBtn').onclick = handleJoinRoom;
  $('#joinCode').onkeydown = (e) => { if (e.key === 'Enter') handleJoinRoom(); };
  $('#recBtn').onclick = handleStartRecording;
  $('#stopBtn').onclick = handleStopRecording;
  $('#copyCodeBtn').onclick = copyRoomCode;
  $('#shareBtn').onclick = shareRoom;
  $('#disconnectBtn').onclick = handleDisconnect;
  $('#disconnectBtn2').onclick = handleDisconnect;
  $('#playbackBtn').onclick = () => {
    if (recordedSamplesCache) playRecording(recordedSamplesCache);
  };
  $('#downloadBtn').onclick = downloadWAV;
  $('#uploadToAnnotateBtn').onclick = goToAnnotationPlatform;
  $('#reRecordBtn').onclick = handleReRecord;
}

document.addEventListener('DOMContentLoaded', init);

// PWA Registration
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
