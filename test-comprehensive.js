#!/usr/bin/env node
"use strict";

/*
  VoiceCapture v3 — Comprehensive Test Suite
  Tests: WAV encoding, room codes, state machine, audio analysis,
         network resilience, memory, edge cases
*/

let passed = 0;
let failed = 0;
let total = 0;

function assert(condition, msg) {
  total++;
  if (condition) {
    passed++;
    console.log('  \x1b[32m✓\x1b[0m ' + msg);
  } else {
    failed++;
    console.log('  \x1b[31m✗\x1b[0m ' + msg);
  }
}

function assertClose(a, b, epsilon, msg) {
  assert(Math.abs(a - b) <= epsilon, msg + ' (got ' + a + ', expected ~' + b + ')');
}

function section(name) {
  console.log('\n\x1b[1m\x1b[36m━━━ ' + name + ' ━━━\x1b[0m');
}

// ============================================================
// 1. WAV ENCODER TESTS
// ============================================================
section('WAV 24-bit Encoder');

function writeStr(view, offset, str) {
  for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

function encodeWAV24(samples, sampleRate) {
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

  var off = 44;
  for (var i = 0; i < numSamples; i++) {
    var s = samples[i];
    if (s > 1) s = 1; else if (s < -1) s = -1;
    var val = s < 0 ? s * 8388608 : s * 8388607;
    val = (val + 0.5) | 0;
    view.setUint8(off, val & 0xFF);
    view.setUint8(off + 1, (val >> 8) & 0xFF);
    view.setUint8(off + 2, (val >> 16) & 0xFF);
    off += 3;
  }
  return { buffer: buffer, view: new DataView(buffer) };
}

// Test 1.1: RIFF header
(function() {
  var samples = new Float32Array(100);
  var wav = encodeWAV24(samples, 48000);
  var v = wav.view;

  assert(String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3)) === 'RIFF', 'RIFF magic');
  assert(String.fromCharCode(v.getUint8(8), v.getUint8(9), v.getUint8(10), v.getUint8(11)) === 'WAVE', 'WAVE format');
  assert(String.fromCharCode(v.getUint8(12), v.getUint8(13), v.getUint8(14), v.getUint8(15)) === 'fmt ', 'fmt chunk');
  assert(String.fromCharCode(v.getUint8(36), v.getUint8(37), v.getUint8(38), v.getUint8(39)) === 'data', 'data chunk');
})();

// Test 1.2: Format fields
(function() {
  var samples = new Float32Array(1000);
  var wav = encodeWAV24(samples, 48000);
  var v = wav.view;

  assert(v.getUint32(4, true) === 36 + 1000 * 3, 'File size correct');
  assert(v.getUint32(16, true) === 16, 'fmt chunk size = 16');
  assert(v.getUint16(20, true) === 1, 'PCM format = 1');
  assert(v.getUint16(22, true) === 1, 'Channels = 1 (mono)');
  assert(v.getUint32(24, true) === 48000, 'Sample rate = 48000');
  assert(v.getUint32(28, true) === 48000 * 3, 'Byte rate = 144000');
  assert(v.getUint16(32, true) === 3, 'Block align = 3');
  assert(v.getUint16(34, true) === 24, 'Bits per sample = 24');
  assert(v.getUint32(40, true) === 1000 * 3, 'Data size correct');
})();

// Test 1.3: 440Hz sine wave — real 24-bit
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate); // 1 second
  for (var i = 0; i < rate; i++) {
    samples[i] = 0.8 * Math.sin(2 * Math.PI * 440 * i / rate);
  }
  var wav = encodeWAV24(samples, rate);
  var v = wav.view;

  // Check 24-bit depth: lower bytes should be non-zero for real 24-bit
  var nonZeroLow = 0;
  for (var i = 0; i < 1000; i++) {
    var off = 44 + i * 3;
    if (v.getUint8(off) !== 0) nonZeroLow++;
  }
  assert(nonZeroLow > 900, 'Real 24-bit: ' + nonZeroLow + '/1000 samples have non-zero lower byte');
})();

// Test 1.4: Clipping at ±1.0
(function() {
  var samples = new Float32Array([1.5, -1.5, 1.0, -1.0, 0.0]);
  var wav = encodeWAV24(samples, 48000);
  var v = wav.view;

  // +1.5 should be clamped to +1.0 → 8388607 (0x7FFFFF)
  var b0 = v.getUint8(44), b1 = v.getUint8(45), b2 = v.getUint8(46);
  var val = b0 | (b1 << 8) | (b2 << 16);
  if (b2 & 0x80) val = val - 0x1000000;
  assert(val === 8388607, 'Clamp +1.5 to max positive: ' + val);

  // -1.5 should be clamped to -1.0 → -8388608 (0x800000)
  b0 = v.getUint8(47); b1 = v.getUint8(48); b2 = v.getUint8(49);
  val = b0 | (b1 << 8) | (b2 << 16);
  if (b2 & 0x80) val = val - 0x1000000;
  assert(val === -8388607 || val === -8388608, 'Clamp -1.5 to near-max negative: ' + val);
})();

// Test 1.5: Silence encoding
(function() {
  var samples = new Float32Array(100);
  var wav = encodeWAV24(samples, 48000);
  var v = wav.view;
  var allZero = true;
  for (var i = 0; i < 100; i++) {
    var off = 44 + i * 3;
    if (v.getUint8(off) !== 0 || v.getUint8(off+1) !== 0 || v.getUint8(off+2) !== 0) {
      allZero = false;
      break;
    }
  }
  assert(allZero, 'Silence encodes to all zeros');
})();

// Test 1.6: Empty samples
(function() {
  var samples = new Float32Array(0);
  var wav = encodeWAV24(samples, 48000);
  assert(wav.buffer.byteLength === 44, 'Empty samples → 44 byte header only');
  assert(wav.view.getUint32(40, true) === 0, 'Data size = 0 for empty');
})();

// Test 1.7: Large file (simulate 3 min at 48kHz)
(function() {
  var sampleCount = 48000 * 180; // 3 minutes
  var expectedSize = 44 + sampleCount * 3;
  var expectedMB = expectedSize / (1024 * 1024);
  assert(expectedMB > 24 && expectedMB < 26, '3 min @ 48kHz/24bit = ' + expectedMB.toFixed(1) + ' MB');
})();


// ============================================================
// 2. ROOM CODE TESTS
// ============================================================
section('Room Code Generation');

function generateRoomCode() {
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var code = '';
  // Simulate crypto.getRandomValues
  var arr = new Uint8Array(6);
  for (var i = 0; i < 6; i++) arr[i] = Math.floor(Math.random() * 256);
  for (var i = 0; i < 6; i++) code += chars[arr[i] % chars.length];
  return code;
}

// Test 2.1: Length and charset
(function() {
  for (var i = 0; i < 100; i++) {
    var code = generateRoomCode();
    if (code.length !== 6) { assert(false, 'Code length != 6'); return; }
    if (/[IO01]/.test(code)) { assert(false, 'Contains confusable chars'); return; }
    if (!/^[A-Z0-9]+$/.test(code)) { assert(false, 'Contains invalid chars: ' + code); return; }
  }
  assert(true, '100 codes: all 6-char alphanumeric, no I/O/0/1');
})();

// Test 2.2: Uniqueness under pressure
(function() {
  var codes = new Set();
  var TOTAL = 10000;
  for (var i = 0; i < TOTAL; i++) codes.add(generateRoomCode());
  var collisions = TOTAL - codes.size;
  assert(collisions < 5, 'Uniqueness: ' + collisions + '/' + TOTAL + ' collisions (should be ~0)');
})();

// Test 2.3: Peer ID format
(function() {
  var code = 'ABC123';
  var peerId = 'vc2-' + code.toUpperCase();
  assert(peerId === 'vc2-ABC123', 'Peer ID format: ' + peerId);
})();

// Test 2.4: Combination space
(function() {
  var chars = 30; // ABCDEFGHJKLMNPQRSTUVWXYZ23456789 = 30 chars
  var combos = Math.pow(chars, 6);
  assert(combos > 700000000, 'Combo space: ' + combos.toLocaleString() + ' (>700M)');
})();


// ============================================================
// 3. STATE MACHINE TESTS
// ============================================================
section('State Machine');

(function() {
  var STATE = {
    IDLE: 'idle', CONNECTING: 'connecting', WAITING: 'waiting',
    CALL_ACTIVE: 'call_active', RECORDING: 'recording',
    PROCESSING: 'processing', QUALITY_CHECK: 'quality_check'
  };

  // Valid transitions
  var validTransitions = [
    ['idle', 'connecting'],
    ['connecting', 'waiting'],
    ['connecting', 'idle'],
    ['waiting', 'call_active'],
    ['waiting', 'idle'],
    ['call_active', 'recording'],
    ['call_active', 'idle'],
    ['recording', 'processing'],
    ['recording', 'idle'],
    ['processing', 'quality_check'],
    ['quality_check', 'call_active'],
    ['quality_check', 'idle'],
  ];

  assert(Object.keys(STATE).length === 7, '7 states defined');
  assert(validTransitions.length === 12, '12 valid transitions');

  // Test all states are unique
  var values = Object.values(STATE);
  assert(new Set(values).size === values.length, 'All state values unique');
})();


// ============================================================
// 4. AUDIO ANALYSIS TESTS
// ============================================================
section('Audio Analysis');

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

  var MIN_DUR = 180, MAX_DUR = 360;
  var checks = [];
  if (duration >= MIN_DUR && duration <= MAX_DUR) {
    checks.push({ pass: true, label: 'Duration' });
  } else {
    checks.push({ pass: false, label: 'Duration' });
  }
  checks.push({ pass: true, label: 'Format' });
  if (peakDb > -3) checks.push({ pass: false, label: 'Peak Level' });
  else if (peakDb < -30) checks.push({ pass: false, label: 'Peak Level' });
  else checks.push({ pass: true, label: 'Peak Level' });
  checks.push(clipPct > 0.1 ? { pass: false, label: 'Clipping' } : { pass: true, label: 'Clipping' });
  checks.push(silencePct > 40 ? { pass: false, label: 'Silence' } : { pass: true, label: 'Silence' });

  return { duration: duration, peakDb: peakDb, clipPct: clipPct, silencePct: silencePct, checks: checks, allPass: checks.every(function(c){return c.pass}) };
}

// Test 4.1: Normal speech-like audio
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate * 200); // 200 seconds (too short)
  for (var i = 0; i < samples.length; i++) {
    samples[i] = 0.3 * Math.sin(2 * Math.PI * 300 * i / rate) + (Math.random() - 0.5) * 0.1;
  }
  var a = analyzeRecording(samples, rate);
  assertClose(a.duration, 200, 0.01, 'Duration detected: 200s');
  assert(a.checks[0].pass, '200s is within valid range (>= 180s)');
})();

// Test 4.2: Perfect 3 min recording
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate * 180);
  for (var i = 0; i < samples.length; i++) {
    samples[i] = 0.3 * Math.sin(2 * Math.PI * 440 * i / rate);
  }
  var a = analyzeRecording(samples, rate);
  assert(a.duration === 180, 'Duration = 180s');
  assert(a.allPass, 'All checks pass for clean 3 min audio');
  assert(a.clipPct === 0, 'No clipping');
  assert(a.silencePct === 0, 'No silence windows');
})();

// Test 4.3: Clipping detection
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate * 180);
  for (var i = 0; i < samples.length; i++) {
    samples[i] = 0.995 * Math.sin(2 * Math.PI * 440 * i / rate);
  }
  // Add clipping
  for (var i = 0; i < 1000; i++) samples[i] = 1.0;
  var a = analyzeRecording(samples, rate);
  assert(a.clipPct > 0, 'Clipping detected: ' + a.clipPct.toFixed(4) + '%');
})();

// Test 4.4: Silence detection
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate * 180);
  // First 90 seconds: audio. Last 90 seconds: silence
  for (var i = 0; i < rate * 90; i++) {
    samples[i] = 0.3 * Math.sin(2 * Math.PI * 440 * i / rate);
  }
  var a = analyzeRecording(samples, rate);
  assert(a.silencePct === 50, 'Silence = 50% (90 of 180 seconds)');
  assert(!a.allPass, 'Fails with 50% silence');
})();

// Test 4.5: Too quiet
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate * 180);
  for (var i = 0; i < samples.length; i++) {
    samples[i] = 0.001 * Math.sin(2 * Math.PI * 440 * i / rate);
  }
  var a = analyzeRecording(samples, rate);
  assert(a.peakDb < -30, 'Peak too low: ' + a.peakDb.toFixed(1) + ' dB');
  assert(!a.allPass, 'Fails for too quiet audio');
})();

// Test 4.6: Too loud (near clipping)
(function() {
  var rate = 48000;
  var samples = new Float32Array(rate * 180);
  for (var i = 0; i < samples.length; i++) {
    samples[i] = 0.95 * Math.sin(2 * Math.PI * 440 * i / rate);
  }
  var a = analyzeRecording(samples, rate);
  assert(a.peakDb > -3, 'Peak high: ' + a.peakDb.toFixed(1) + ' dB');
  assert(!a.allPass, 'Fails for too loud audio');
})();


// ============================================================
// 5. NETWORK QUALITY LOGIC TESTS
// ============================================================
section('Network Quality Logic');

function classifyNetQuality(rtt, lossPct, bytesChanged) {
  if (rtt < 0 && !bytesChanged) return 'dead';
  if (rtt > 300 || lossPct > 8) return 'poor';
  if (rtt > 150 || lossPct > 2) return 'ok';
  return 'good';
}

(function() {
  assert(classifyNetQuality(50, 0, true) === 'good', 'RTT 50ms, 0% loss = good');
  assert(classifyNetQuality(100, 1, true) === 'good', 'RTT 100ms, 1% loss = good');
  assert(classifyNetQuality(200, 0, true) === 'ok', 'RTT 200ms, 0% loss = ok');
  assert(classifyNetQuality(100, 5, true) === 'ok', 'RTT 100ms, 5% loss = ok');
  assert(classifyNetQuality(400, 0, true) === 'poor', 'RTT 400ms, 0% loss = poor');
  assert(classifyNetQuality(100, 15, true) === 'poor', 'RTT 100ms, 15% loss = poor');
  assert(classifyNetQuality(-1, 0, false) === 'dead', 'No RTT, no bytes = dead');
  assert(classifyNetQuality(500, 20, true) === 'poor', 'RTT 500ms, 20% loss = poor');
})();


// ============================================================
// 6. ADAPTIVE BITRATE LOGIC TESTS
// ============================================================
section('Adaptive Bitrate');

function getTargetBitrate(quality) {
  if (quality === 'good') return 48000;
  if (quality === 'ok') return 24000;
  return 16000;
}

(function() {
  assert(getTargetBitrate('good') === 48000, 'Good → 48kbps');
  assert(getTargetBitrate('ok') === 24000, 'OK → 24kbps');
  assert(getTargetBitrate('poor') === 16000, 'Poor → 16kbps');
  assert(getTargetBitrate('dead') === 16000, 'Dead → 16kbps');
})();


// ============================================================
// 7. BUFFERED MESSAGE QUEUE TESTS
// ============================================================
section('Buffered Data Channel');

(function() {
  var queue = [];

  // Simulate sendData when disconnected
  function sendData(msg, connOpen) {
    if (connOpen) return true;
    if (msg.type !== 'hb') queue.push(msg);
    return false;
  }

  sendData({ type: 'hb' }, false);
  assert(queue.length === 0, 'Heartbeat not buffered');

  sendData({ type: 'startRecording' }, false);
  assert(queue.length === 1, 'Control message buffered');

  sendData({ type: 'stopRecording' }, false);
  assert(queue.length === 2, 'Second control message buffered');

  sendData({ type: 'ready', role: 'host' }, false);
  assert(queue.length === 3, 'Ready message buffered');

  // Flush
  var flushed = queue.splice(0);
  assert(flushed.length === 3, 'Flushed 3 messages');
  assert(queue.length === 0, 'Queue empty after flush');
})();


// ============================================================
// 8. SAMPLE MERGER TESTS
// ============================================================
section('Sample Merger');

(function() {
  var chunks = [
    new Float32Array([1, 2, 3]),
    new Float32Array([4, 5]),
    new Float32Array([6])
  ];

  var totalLength = 0;
  for (var i = 0; i < chunks.length; i++) totalLength += chunks[i].length;
  var merged = new Float32Array(totalLength);
  var offset = 0;
  for (var i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], offset);
    offset += chunks[i].length;
  }

  assert(merged.length === 6, 'Merged length = 6');
  assert(merged[0] === 1 && merged[5] === 6, 'Values preserved in order');
})();

// Edge: single chunk
(function() {
  var chunks = [new Float32Array([10, 20, 30])];
  var merged = new Float32Array(chunks[0].length);
  merged.set(chunks[0]);
  assert(merged.length === 3, 'Single chunk merge works');
})();

// Edge: empty chunks
(function() {
  var chunks = [new Float32Array(0), new Float32Array([1, 2]), new Float32Array(0)];
  var totalLength = 0;
  for (var i = 0; i < chunks.length; i++) totalLength += chunks[i].length;
  assert(totalLength === 2, 'Empty chunks handled');
})();


// ============================================================
// 9. WAV BACKEND COMPATIBILITY TESTS
// ============================================================
section('Backend Compatibility (Code.gs validation)');

/*
  Code.gs validates:
  - channels at byte offset 22 (little-endian uint16) == 1
  - sampleRate at byte offset 24 (little-endian uint32) == 48000
  - bitsPerSample at byte offset 34 (little-endian uint16) == 24
*/
(function() {
  var samples = new Float32Array(1000);
  for (var i = 0; i < 1000; i++) samples[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / 48000);
  var wav = encodeWAV24(samples, 48000);
  var v = wav.view;

  assert(v.getUint16(22, true) === 1, 'Channels (offset 22) = 1');
  assert(v.getUint32(24, true) === 48000, 'Sample rate (offset 24) = 48000');
  assert(v.getUint16(34, true) === 24, 'Bits per sample (offset 34) = 24');
  assert(v.getUint16(20, true) === 1, 'Audio format (offset 20) = PCM(1)');
})();


// ============================================================
// 10. MEMORY & PERFORMANCE TESTS
// ============================================================
section('Memory & Performance');

// Test: WAV encode doesn't corrupt for large files
(function() {
  var rate = 48000;
  var dur = 5; // 5 seconds for test speed
  var samples = new Float32Array(rate * dur);
  for (var i = 0; i < samples.length; i++) {
    samples[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / rate);
  }

  var wav = encodeWAV24(samples, rate);
  var expectedSize = 44 + samples.length * 3;
  assert(wav.buffer.byteLength === expectedSize, '5s WAV size = ' + expectedSize + ' bytes');

  // Verify header still correct after large encoding
  var v = wav.view;
  assert(v.getUint32(4, true) === 36 + samples.length * 3, 'Large file: RIFF size correct');
  assert(v.getUint32(40, true) === samples.length * 3, 'Large file: data size correct');
})();

// Test: Chunk-based sample collection
(function() {
  var chunks = [];
  var total = 0;
  // Simulate 60 seconds of 128-sample chunks (like AudioWorklet)
  var chunkCount = Math.ceil(48000 * 60 / 128);
  for (var i = 0; i < chunkCount; i++) {
    chunks.push(new Float32Array(128));
    total += 128;
  }
  assert(chunks.length === chunkCount, chunkCount + ' chunks created for 60s');
  assert(total === chunkCount * 128, 'Total samples = ' + total);

  // Merge performance
  var start = Date.now();
  var totalLength = 0;
  for (var i = 0; i < chunks.length; i++) totalLength += chunks[i].length;
  var merged = new Float32Array(totalLength);
  var offset = 0;
  for (var i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], offset);
    offset += chunks[i].length;
  }
  var elapsed = Date.now() - start;
  assert(elapsed < 1000, 'Merge 60s of chunks in ' + elapsed + 'ms (< 1s)');
})();


// ============================================================
// 11. ICE RESTART LOGIC TESTS
// ============================================================
section('ICE Restart Logic');

(function() {
  var iceRestartAttempts = 0;
  var MAX = 3;

  function shouldRestart(quality) {
    if (quality === 'dead' && iceRestartAttempts < MAX) {
      iceRestartAttempts++;
      return true;
    }
    return false;
  }

  assert(shouldRestart('good') === false, 'No restart on good');
  assert(shouldRestart('dead') === true, 'Restart on dead (1/3)');
  assert(shouldRestart('dead') === true, 'Restart on dead (2/3)');
  assert(shouldRestart('dead') === true, 'Restart on dead (3/3)');
  assert(shouldRestart('dead') === false, 'No restart after max attempts');
  assert(iceRestartAttempts === 3, 'Exactly 3 attempts made');
})();


// ============================================================
// 12. EDGE CASES
// ============================================================
section('Edge Cases');

// Test: NaN/Infinity in samples
(function() {
  var samples = new Float32Array([0, NaN, Infinity, -Infinity, 0.5]);
  var wav = encodeWAV24(samples, 48000);
  // Should not crash
  assert(wav.buffer.byteLength === 44 + 15, 'NaN/Infinity in samples: no crash');
})();

// Test: Very short recording (1 sample)
(function() {
  var samples = new Float32Array([0.42]);
  var wav = encodeWAV24(samples, 48000);
  var v = wav.view;
  assert(wav.buffer.byteLength === 47, 'Single sample WAV = 47 bytes');
  assert(v.getUint32(40, true) === 3, 'Data size = 3 for 1 sample');
})();

// Test: Max length room code input filtering
(function() {
  var input = 'abc123!@#xyz';
  var filtered = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  assert(filtered === 'ABC123XYZ', 'Input filter removes special chars');
})();

// Test: Duration bar percentage
(function() {
  var maxDuration = 360;
  var tests = [
    [0, 0],
    [180, 50],
    [360, 100],
    [720, 100] // capped at 100
  ];
  for (var i = 0; i < tests.length; i++) {
    var elapsed = tests[i][0];
    var expected = tests[i][1];
    var pct = Math.min(100, (elapsed / maxDuration) * 100);
    assertClose(pct, expected, 0.1, 'Duration bar: ' + elapsed + 's = ' + pct + '%');
  }
})();


// ============================================================
// SPEAKER PROFILE TESTS
// ============================================================
section('Speaker Profile');

// Mock localStorage for profile tests
var mockStorage = {};
var origGetItem = null;
var origSetItem = null;
var origRemoveItem = null;

(function() {
  /* Simulate profile functions extracted from record.js logic */
  var LANG_NAMES = {
    hi: 'Hindi', bn: 'Bengali', ta: 'Tamil', te: 'Telugu', mr: 'Marathi',
    kn: 'Kannada', gu: 'Gujarati', ml: 'Malayalam', ur: 'Urdu', pa: 'Punjabi',
    or: 'Odia', ne: 'Nepali', as: 'Assamese', brx: 'Bodo', doi: 'Dogri',
    gom: 'Konkani', kas: 'Kashmiri', mai: 'Maithili', mni: 'Manipuri',
    san: 'Sanskrit', sat: 'Santali', snd: 'Sindhi'
  };

  // Test: All 22 languages have names
  assert(Object.keys(LANG_NAMES).length === 22, 'LANG_NAMES has 22 languages');

  // Test: P0 languages present
  var p0 = ['hi', 'bn', 'ta', 'te', 'mr', 'kn', 'gu', 'ml', 'ur', 'pa'];
  var allP0 = p0.every(function(c) { return LANG_NAMES[c]; });
  assert(allP0, 'All 10 P0 languages present');

  // Test: P1 languages present
  var p1 = ['or', 'ne', 'as', 'brx', 'doi', 'gom', 'kas', 'mai', 'mni', 'san', 'sat', 'snd'];
  var allP1 = p1.every(function(c) { return LANG_NAMES[c]; });
  assert(allP1, 'All 12 P1 languages present');

  // Test: hasProfile logic
  function hasProfile(store) {
    return !!(store.vc_speakerName && store.vc_language && store.vc_gender && store.vc_ageRange);
  }

  assert(!hasProfile({}), 'hasProfile: false when empty');
  assert(!hasProfile({ vc_speakerName: 'test' }), 'hasProfile: false when partial');
  assert(!hasProfile({ vc_speakerName: 'test', vc_language: 'hi', vc_gender: 'male' }), 'hasProfile: false without ageRange');
  assert(hasProfile({ vc_speakerName: 'test', vc_language: 'hi', vc_gender: 'male', vc_ageRange: '18-25' }), 'hasProfile: true when complete');

  // Test: filename generation with speaker profile
  var lang = 'hi';
  var speaker = 'Rahul_01';
  var roomCode = 'XYZ789';
  var ts = '2024-01-15T10-30-00';
  var fname = lang + '_' + roomCode + '_' + speaker + '_' + ts + '.wav';
  assert(fname === 'hi_XYZ789_Rahul_01_2024-01-15T10-30-00.wav', 'Filename includes speaker name');

  // Test: filename fallback without profile
  var speaker2 = 'spk1';
  var fname2 = lang + '_' + roomCode + '_' + speaker2 + '_' + ts + '.wav';
  assert(fname2 === 'hi_XYZ789_spk1_2024-01-15T10-30-00.wav', 'Filename fallback without name');

  // Test: backward compat — aap_userLang set
  var store = {};
  store.vc_language = 'ta';
  store.aap_userLang = store.vc_language;
  assert(store.aap_userLang === 'ta', 'aap_userLang backward compat set correctly');

  // Test: profile validation — all required fields
  function validateProfile(name, lang, gender, age) {
    if (!name || !name.trim()) return 'name_missing';
    if (!lang) return 'lang_missing';
    if (!gender) return 'gender_missing';
    if (!age) return 'age_missing';
    return 'valid';
  }

  assert(validateProfile('', 'hi', 'male', '18-25') === 'name_missing', 'Validation: empty name rejected');
  assert(validateProfile('  ', 'hi', 'male', '18-25') === 'name_missing', 'Validation: whitespace name rejected');
  assert(validateProfile('test', '', 'male', '18-25') === 'lang_missing', 'Validation: empty lang rejected');
  assert(validateProfile('test', 'hi', '', '18-25') === 'gender_missing', 'Validation: empty gender rejected');
  assert(validateProfile('test', 'hi', 'male', '') === 'age_missing', 'Validation: empty age rejected');
  assert(validateProfile('Rahul_01', 'hi', 'male', '18-25') === 'valid', 'Validation: valid profile accepted');
})();


// SECURITY HARDENING TESTS
// ============================================================

section('Security Hardening');

(function(){
  // sanitizeInput tests
  function sanitizeInput(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/<[^>]*>/g, '').replace(/[^\w\s\-_.@()]/gi, '').trim().slice(0, 100);
  }

  assert(sanitizeInput('<script>alert("xss")</script>') === 'alert(xss)', 'sanitizeInput: strips HTML tags');
  assert(sanitizeInput('  hello world  ') === 'hello world', 'sanitizeInput: trims whitespace');
  assert(sanitizeInput('a'.repeat(200)).length === 100, 'sanitizeInput: limits to 100 chars');
  assert(sanitizeInput(null) === '', 'sanitizeInput: handles null');
  assert(sanitizeInput(undefined) === '', 'sanitizeInput: handles undefined');
  assert(sanitizeInput(123) === '', 'sanitizeInput: handles number');
  assert(sanitizeInput('Rahul_01') === 'Rahul_01', 'sanitizeInput: allows underscore');
  assert(sanitizeInput('test@name') === 'test@name', 'sanitizeInput: allows @');

  // sanitizeRoomCode tests
  function sanitizeRoomCode(code) {
    if (typeof code !== 'string') return '';
    return code.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 6);
  }

  assert(sanitizeRoomCode('abc123') === 'ABC123', 'sanitizeRoomCode: uppercase conversion');
  assert(sanitizeRoomCode('AB-C1 23!') === 'ABC123', 'sanitizeRoomCode: strips special chars');
  assert(sanitizeRoomCode('ABCDEFGH') === 'ABCDEF', 'sanitizeRoomCode: limits to 6 chars');
  assert(sanitizeRoomCode(null) === '', 'sanitizeRoomCode: handles null');
  assert(sanitizeRoomCode('') === '', 'sanitizeRoomCode: handles empty');

  // Data message validation
  var allowed = ['hb','startRecording','stopRecording','ready'];
  function validateMsg(data) {
    if (!data || typeof data !== 'object') return false;
    if (typeof data.type !== 'string') return false;
    if (allowed.indexOf(data.type) === -1) return false;
    return true;
  }

  assert(validateMsg({type:'hb'}) === true, 'validateMsg: heartbeat valid');
  assert(validateMsg({type:'startRecording'}) === true, 'validateMsg: startRecording valid');
  assert(validateMsg({type:'stopRecording'}) === true, 'validateMsg: stopRecording valid');
  assert(validateMsg({type:'ready'}) === true, 'validateMsg: ready valid');
  assert(validateMsg({type:'evil'}) === false, 'validateMsg: unknown type rejected');
  assert(validateMsg({type:123}) === false, 'validateMsg: non-string type rejected');
  assert(validateMsg(null) === false, 'validateMsg: null rejected');
  assert(validateMsg('string') === false, 'validateMsg: string rejected');
  assert(validateMsg({}) === false, 'validateMsg: empty object rejected');

  // Frozen config tests
  var testState = Object.freeze({ IDLE: 'idle', RECORDING: 'recording' });
  assert(testState.IDLE === 'idle', 'Frozen state: readable');
  try { testState.IDLE = 'hacked'; } catch(e) {}
  assert(testState.IDLE === 'idle', 'Frozen state: immutable');

  var testICE = Object.freeze([Object.freeze({urls:'stun:test'})]);
  try { testICE[0] = {urls:'evil'}; } catch(e) {}
  assert(testICE[0].urls === 'stun:test', 'Frozen ICE: immutable');

  // Profile validation with allowed values
  var validLangs = ['hi','bn','ta','te','mr','kn','gu','ml','ur','pa','or','ne','as','brx','doi','gom','kas','mai','mni','san','sat','snd'];
  var validGenders = ['male','female','other'];
  var validAges = ['18-25','26-35','36-45','46-55','56+'];

  assert(validLangs.indexOf('hi') !== -1, 'Lang validation: Hindi valid');
  assert(validLangs.indexOf('xx') === -1, 'Lang validation: unknown rejected');
  assert(validGenders.indexOf('male') !== -1, 'Gender validation: male valid');
  assert(validGenders.indexOf('robot') === -1, 'Gender validation: unknown rejected');
  assert(validAges.indexOf('18-25') !== -1, 'Age validation: 18-25 valid');
  assert(validAges.indexOf('999') === -1, 'Age validation: unknown rejected');
})();


// BLEED DETECTION TESTS
// ============================================================

section('Cross-channel Bleed Detection');

(function(){
  const BLEED_WARN_DB=8, eps=1e-9;
  function pct(sorted,p){if(!sorted.length)return 0;
    const i=Math.min(sorted.length-1,Math.max(0,Math.floor(sorted.length*p)));return sorted[i]}
  function analyzeBleed(localEnv,remoteEnv){
    const n=Math.min(localEnv.length,remoteEnv.length);
    if(n<50)return null;
    const rSorted=remoteEnv.slice(0,n).slice().sort((a,b)=>a-b);
    const rLoudThr=pct(rSorted,0.80), rQuietThr=pct(rSorted,0.35);
    if(rLoudThr<=0)return null;
    const whenLoud=[],whenQuiet=[];
    for(let i=0;i<n;i++){
      if(remoteEnv[i]>=rLoudThr)whenLoud.push(localEnv[i]);
      else if(remoteEnv[i]<=rQuietThr)whenQuiet.push(localEnv[i])}
    if(whenLoud.length<15||whenQuiet.length<15)return null;
    whenLoud.sort((a,b)=>a-b);whenQuiet.sort((a,b)=>a-b);
    const floorLoud=pct(whenLoud,0.20), floorQuiet=pct(whenQuiet,0.20);
    const lSorted=localEnv.slice(0,n).slice().sort((a,b)=>a-b);
    const ownVoice=pct(lSorted,0.95);
    const db=20*Math.log10((floorLoud+eps)/(floorQuiet+eps));
    const ratioDb=20*Math.log10((floorLoud+eps)/(ownVoice+eps));
    return {db,ratioDb,verdict:db>=BLEED_WARN_DB?'bleed':'clean'}}

  // Build a 200-frame conversation: the two take turns, plus a noise floor.
  function build(leak, noise){
    noise=noise===undefined?0.002:noise;
    const L=[],R=[];
    for(let i=0;i<200;i++){
      const remoteTalking = (i%40)<18;        // their turn
      const localTalking  = (i%40)>=22 && (i%40)<38;  // my turn
      const r = remoteTalking ? 0.30 : 0.0005;
      let l = noise + (localTalking?0.28:0);
      if(remoteTalking) l += r*leak;          // their voice entering my mic
      R.push(r); L.push(l)}
    return {L,R}}

  let c=build(0);                 // headphones: nothing leaks
  let r=analyzeBleed(c.L,c.R);
  assert(r!==null,'clean: returns a result');
  assert(r.verdict==='clean','clean: verdict is clean (got '+r.verdict+')');
  assert(Math.abs(r.db)<2,'clean: floor barely moves ('+r.db.toFixed(1)+' dB)');

  c=build(0.25);                  // loudspeaker: strong leak
  r=analyzeBleed(c.L,c.R);
  assert(r.verdict==='bleed','loud leak: detected (db='+r.db.toFixed(1)+')');
  assert(r.db>20,'loud leak: large floor lift ('+r.db.toFixed(1)+' dB)');
  assert(r.ratioDb<0,'loud leak: leak quieter than own voice ('+r.ratioDb.toFixed(1)+' dB)');

  c=build(0.03);                  // quiet but audible leak
  r=analyzeBleed(c.L,c.R);
  assert(r.verdict==='bleed','faint leak: still detected ('+r.db.toFixed(1)+' dB)');

  c=build(0.0015);                // leak below the room noise floor
  r=analyzeBleed(c.L,c.R);
  assert(r.verdict==='clean','leak under the noise floor is not flagged ('+r.db.toFixed(1)+' dB)');

  // noisy room must not fake a bleed
  c=build(0,0.02);
  r=analyzeBleed(c.L,c.R);
  assert(r.verdict==='clean','noisy room, no leak: still clean ('+r.db.toFixed(1)+' dB)');

  // guards
  assert(analyzeBleed([],[])===null,'empty input returns null');
  assert(analyzeBleed([0.1,0.2],[0.1,0.2])===null,'too short returns null');
  assert(analyzeBleed(new Array(200).fill(0.1),new Array(200).fill(0))===null,'silent remote returns null');
  const one=build(0.25);
  assert(analyzeBleed(one.L.slice(0,120),one.R)!==null,'uneven lengths handled');
})();


// TURN / NETWORK VERDICT TESTS
// ============================================================

section('TURN & Network Verdict');

(function(){
  function normaliseTurnEntry(e){
    if(!e||!e.urls)return null;
    const urls=e.urls;
    if(typeof urls==='string'&&urls.indexOf('stun:')===0)return null;
    return {urls,username:e.username||'',credential:e.credential||''}}

  assert(normaliseTurnEntry({urls:'stun:a:19302'})===null,'STUN entry rejected from TURN list');
  assert(normaliseTurnEntry(null)===null,'null entry rejected');
  assert(normaliseTurnEntry({username:'u'})===null,'entry without urls rejected');
  let n=normaliseTurnEntry({urls:'turn:h:3478',username:'u',credential:'p'});
  assert(n.urls==='turn:h:3478'&&n.username==='u'&&n.credential==='p','turn entry kept whole');
  n=normaliseTurnEntry({urls:'turns:h:443?transport=tcp'});
  assert(n.username===''&&n.credential==='','missing creds default to empty, not undefined');

  // iceServers(): relay-only must drop STUN entirely
  const STUN=[{urls:'stun:a'},{urls:'stun:b'}];
  function iceServers(turn,relayOnly){
    let list=turn.length?turn.slice():[];
    if(!relayOnly)list=STUN.concat(list);
    return list}
  const T=[{urls:'turn:t:3478',username:'u',credential:'p'}];
  assert(iceServers(T,false).length===3,'normal mode: STUN + TURN');
  assert(iceServers(T,true).length===1,'relay mode: only TURN');
  assert(iceServers(T,true)[0].urls==='turn:t:3478','relay mode keeps the TURN entry');
  assert(iceServers([],false).length===2,'no TURN configured: STUN only');
  assert(iceServers([],true).length===0,'relay mode without TURN yields nothing');

  // verdict from probe results
  function verdictOf(direct,relayOk){
    if(!direct.host&&!direct.srflx&&!relayOk)return 'blocked';
    if(relayOk)return 'relay-ready';
    if(direct.srflx)return 'direct-maybe';
    return 'no-turn'}
  assert(verdictOf({host:true,srflx:true},true)==='relay-ready','STUN + TURN -> relay-ready');
  assert(verdictOf({host:true,srflx:true},false)==='direct-maybe','STUN only -> direct-maybe');
  assert(verdictOf({host:true,srflx:false},false)==='no-turn','host only -> no-turn');
  assert(verdictOf({host:false,srflx:false},false)==='blocked','nothing -> blocked');
  assert(verdictOf({host:false,srflx:false},true)==='relay-ready','relay rescues a blocked direct path');

  // relay escalation: only after repeated failure, only once, only with TURN
  function shouldEscalate(attempts,hasTurn,already){return attempts>=2&&hasTurn&&!already}
  assert(shouldEscalate(1,true,false)===false,'no escalation on first failure');
  assert(shouldEscalate(2,true,false)===true,'escalates on second failure');
  assert(shouldEscalate(3,false,false)===false,'never escalates without TURN');
  assert(shouldEscalate(3,true,true)===false,'never escalates twice');

  // candidate-pair -> path
  function pathOf(lt,rt){return (lt==='relay'||rt==='relay')?'relay':'direct'}
  assert(pathOf('host','host')==='direct','host/host is direct');
  assert(pathOf('srflx','srflx')==='direct','srflx/srflx is direct');
  assert(pathOf('relay','srflx')==='relay','relay on either side counts as relay');
  assert(pathOf('srflx','relay')==='relay','relay on remote side counts too');
})();


// ============================================================
// RESULTS
// ============================================================
console.log('\n' + '='.repeat(50));
console.log('\x1b[1m  Total: ' + total + '  |  \x1b[32mPassed: ' + passed + '\x1b[0m\x1b[1m  |  ' +
  (failed > 0 ? '\x1b[31m' : '\x1b[32m') + 'Failed: ' + failed + '\x1b[0m');
console.log('='.repeat(50));

if (failed > 0) process.exit(1);
