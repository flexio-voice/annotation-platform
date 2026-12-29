/* Copies the microphone samples, untouched, off the page's main thread.
   Sent in blocks of 2048 so a busy phone is not flooded with messages. */
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.b = new Float32Array(2048); this.n = 0;
    this.port.onmessage = () => { this.flush(); this.port.postMessage({ done: 1 }); };   // Stop was pressed
  }
  flush() {
    if (!this.n) return;
    const s = this.b.slice(0, this.n); this.n = 0;
    this.port.postMessage({ s: s }, [s.buffer]);
  }
  process(inputs) {
    const c = inputs[0] && inputs[0][0];
    if (c && c.length) {
      if (this.n + c.length > this.b.length) this.flush();
      if (c.length > this.b.length) this.port.postMessage({ s: new Float32Array(c) });
      else { this.b.set(c, this.n); this.n += c.length; }
    }
    return true;
  }
}
registerProcessor('rp', Recorder);
