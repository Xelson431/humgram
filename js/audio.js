// Browser audio I/O: microphone capture through an AudioWorklet tap, playback through the same context.

const TAP_SOURCE = `
class HumgramTap extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(2048); this.pos = 0; }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.pos++] = channel[i];
        if (this.pos === this.buffer.length) {
          this.port.postMessage(this.buffer, [this.buffer.buffer]);
          this.buffer = new Float32Array(2048);
          this.pos = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("humgram-tap", HumgramTap);
`;

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.tap = null;
    this.onBlock = null;
    this.muted = false;
    this.playing = null;
  }

  get sampleRate() { return this.ctx ? this.ctx.sampleRate : 0; }

  // Must be called from a user gesture. Asks for the microphone before creating the context:
  // Safari reconfigures the audio hardware when the mic starts and stalls an already-running context.
  async open() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      video: false,
    });
    let ctx = new AudioContext();
    if (ctx.sampleRate !== 44100 && ctx.sampleRate !== 48000) {
      await ctx.close().catch(() => {});
      ctx = new AudioContext({ sampleRate: 48000 });
    }
    ctx.resume().catch(() => {});
    const url = URL.createObjectURL(new Blob([TAP_SOURCE], { type: "application/javascript" }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const tap = new AudioWorkletNode(ctx, "humgram-tap", { numberOfInputs: 1, numberOfOutputs: 0 });
    tap.port.onmessage = (event) => {
      if (!this.muted && this.onBlock) this.onBlock(event.data);
    };
    const source = ctx.createMediaStreamSource(stream);
    source.connect(tap);
    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => {
        if (this.onTrackEnded) this.onTrackEnded();
      });
    }
    this.ctx = ctx;
    this.stream = stream;
    this.source = source;
    this.tap = tap;
    return this;
  }

  // While muted, mic blocks are dropped (we are playing sound and must not hear ourselves).
  setMuted(muted) { this.muted = muted; }

  // Plays mono Float32 samples at the context rate; resolves handle.done when playback ends.
  play(samples) {
    const ctx = this.ctx;
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const handle = {
      samples,
      startedAt: ctx.currentTime,
      duration: samples.length / ctx.sampleRate,
      done,
      stop() { try { src.stop(); } catch { /* not started */ } },
    };
    src.onended = () => {
      if (this.playing === handle) this.playing = null;
      resolveDone();
    };
    this.playing = handle;
    ctx.resume().catch(() => {});
    src.start();
    return handle;
  }

  stopPlayback() {
    const playing = this.playing;
    if (!playing) return;
    this.playing = null;
    playing.stop();
  }

  close() {
    this.stopPlayback();
    this.muted = true;
    if (this.stream) this.stream.getTracks().forEach((track) => track.stop());
    if (this.source) { try { this.source.disconnect(); } catch { /* already gone */ } }
    if (this.tap) {
      this.tap.port.onmessage = null;
      try { this.tap.disconnect(); } catch { /* already gone */ }
    }
    if (this.ctx) this.ctx.close().catch(() => {});
    this.ctx = null; this.stream = null; this.source = null; this.tap = null;
  }
}
