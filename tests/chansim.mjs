// Shared acoustic-channel simulator for the modem bake-off.
export const RATE = 48000;

// Catmull-Rom resample: out[i] = in[i * factor] (factor > 1 => shorter/higher pitch).
export function resample(samples, factor) {
  const n = Math.floor((samples.length - 1) / factor);
  const out = new Float32Array(n);
  const at = (i) => samples[Math.max(0, Math.min(samples.length - 1, i))];
  for (let i = 0; i < n; i++) {
    const x = i * factor;
    const i0 = Math.floor(x), t = x - i0;
    const p0 = at(i0 - 1), p1 = at(i0), p2 = at(i0 + 1), p3 = at(i0 + 2);
    out[i] = 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
  }
  return out;
}

// taps: [[delayMs, gain], ...]
export function multipath(samples, taps) {
  const out = new Float32Array(samples.length);
  for (const [ms, gain] of taps) {
    const d = ms * RATE / 1000;
    const di = Math.floor(d), df = d - di;
    for (let i = di; i < samples.length; i++) {
      const j = i - di;
      out[i] += gain * ((1 - df) * samples[j] + (df > 0 ? df * samples[Math.max(0, j - 1)] : 0));
    }
  }
  return out;
}

function biquad(samples, b0, b1, b2, a1, a2) {
  const out = new Float32Array(samples.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y; out[i] = y;
  }
  return out;
}
export function highpass(samples, fc, q = 0.7071) {
  const w = 2 * Math.PI * fc / RATE, cs = Math.cos(w), al = Math.sin(w) / (2 * q);
  const a0 = 1 + al;
  return biquad(samples, (1 + cs) / 2 / a0, -(1 + cs) / a0, (1 + cs) / 2 / a0, -2 * cs / a0, (1 - al) / a0);
}
export function lowpass(samples, fc, q = 0.7071) {
  const w = 2 * Math.PI * fc / RATE, cs = Math.cos(w), al = Math.sin(w) / (2 * q);
  const a0 = 1 + al;
  return biquad(samples, (1 - cs) / 2 / a0, (1 - cs) / a0, (1 - cs) / 2 / a0, -2 * cs / a0, (1 - al) / a0);
}
// Speaker/mic band: 250 Hz .. 3200 Hz, 2nd order each.
export function bandpass(samples, lo = 250, hi = 3200) {
  return lowpass(highpass(samples, lo), hi);
}
export function awgn(samples, snrDb, seed = 1) {
  let sig = 0; for (const v of samples) sig += v * v; sig /= samples.length;
  const nv = sig / Math.pow(10, snrDb / 10);
  let s = seed >>> 0 || 1;
  const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const u1 = Math.max(rnd(), 1e-12), u2 = rnd();
    out[i] = samples[i] + Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * Math.sqrt(nv);
  }
  return out;
}
export function softclip(samples, drive = 1.5) {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.tanh(samples[i] * drive) / drive;
  return out;
}
// Global gain so RMS hits target (models phone speaker volume).
export function setRms(samples, rms = 0.1) {
  let s = 0; for (const v of samples) s += v * v; s = Math.sqrt(s / samples.length) || 1;
  const g = rms / s, out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] * g;
  return out;
}
// Lead-in silence with jitter, as a mic would hear it.
export function pad(samples, leadSamples, tailSamples = RATE / 2) {
  const out = new Float32Array(leadSamples + samples.length + tailSamples);
  out.set(samples, leadSamples);
  return out;
}

export const ROOM_TAPS = [[0, 1.0], [1.5, 0.55], [3.2, -0.35], [5.5, 0.25], [8.1, -0.18], [11.3, 0.12], [17.0, -0.08]];
export const HARD_TAPS = [[0, 1.0], [2.1, 0.7], [5.5, -0.5], [9.0, 0.4], [14.0, -0.3], [22.0, 0.2], [33.0, -0.12]];

// Build the named channel scenarios; returns Float32Array ready for a decoder.
export function throughChannel(samples, scenario, seed = 1) {
  const lead = 4000 + (seed * 977) % 9000;
  let s = pad(samples, lead);
  switch (scenario) {
    case "clean": return s;
    case "bp": return bandpass(s);
    case "room": return bandpass(multipath(s, ROOM_TAPS));
    case "room_sfo": return bandpass(resample(multipath(s, ROOM_TAPS), 1 + 127e-6));
    case "room_sfo_neg": return bandpass(resample(multipath(s, ROOM_TAPS), 1 - 127e-6));
    case "room_20": return awgn(bandpass(multipath(s, ROOM_TAPS)), 20, seed);
    case "room_10": return awgn(bandpass(multipath(s, ROOM_TAPS)), 10, seed);
    case "room_5": return awgn(bandpass(multipath(s, ROOM_TAPS)), 5, seed);
    case "room_0": return awgn(bandpass(multipath(s, ROOM_TAPS)), 0, seed);
    case "room_full": return softclip(awgn(bandpass(resample(multipath(s, ROOM_TAPS), 1 + 80e-6)), 12, seed), 1.2);
    case "harsh": return softclip(awgn(bandpass(resample(multipath(s, HARD_TAPS), 1 + 250e-6)), 10, seed), 1.2);
    default: throw new Error("unknown scenario " + scenario);
  }
}
