// ROBUSTO OFDM modem wrapper + call-sign helpers. No DOM: used by the browser app and Node tests.

export const LEAD_SILENCE_S = 0.1;
// Every device uses the same modem preamble call sign; the human name travels encrypted inside the frame.
export const MODEM_CALLSIGN = "HUMGRAM";

const BASE40 = "  -/0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"; // 0: space, 2: '-', 3: '/', 4-13: digits, 14-39: A-Z
const DECODER_BLOCK = 1024;
const DECODED_FRAME = 1 << 11;
const utf8 = new TextDecoder();

// Uppercase, keep only base-40 call sign characters, at most 9.
export function sanitizeCallSign(raw, fallback = "WAVE") {
  const s = String(raw ?? "").toUpperCase().replace(/[^A-Z0-9 /-]/g, "").replace(/\s+/g, " ").trim().slice(0, 9).trim();
  return s || fallback;
}

export function callSignToBase40(name) {
  let acc = 0n;
  for (const c of String(name).toUpperCase()) {
    let d;
    if (c === " ") d = 0;
    else if (c === "-") d = 2;
    else if (c === "/") d = 3;
    else if (c >= "0" && c <= "9") d = c.charCodeAt(0) - 48 + 4;
    else if (c >= "A" && c <= "Z") d = c.charCodeAt(0) - 65 + 14;
    else throw new Error(`call sign character "${c}" is not allowed`);
    acc = acc * 40n + BigInt(d);
  }
  if (acc <= 0n || acc >= 262144000000000n) throw new Error("call sign out of range");
  return acc;
}

export function base40ToCallSign(value) {
  let v = BigInt(value);
  let s = "";
  for (let i = 0; i < 9; i++) { s = BASE40[Number(v % 40n)] + s; v /= 40n; }
  return s.trim();
}

// encoder/decoder: the exports objects of encoder_<rate>.wasm / decoder_<rate>.wasm, ctors already called.
export function createModem({ encoder, decoder, rate, callSign, onFrame }) {
  let sign = callSignToBase40(callSign);
  const leadSamples = Math.round(LEAD_SILENCE_S * rate);

  function setCallSign(name) { sign = callSignToBase40(name); }

  // Encode one frame payload in the given mode; returns samples (with a short lead-in silence for playback).
  function encode(mode, payload) {
    const parts = [];
    let frameSamples = 0;
    const take = (len) => {
      if (len > 0) {
        parts.push(new Float32Array(encoder.memory.buffer, encoder.audio.value, len).slice());
        frameSamples += len;
      }
    };
    const first = encoder.start(mode);
    if (first < 0) throw new Error(`modem rejected mode ${mode}`);
    take(first);
    new Uint8Array(encoder.memory.buffer, encoder.payload.value, payload.length).set(payload);
    if (encoder.begin(payload.length, sign) < 0) throw new Error(`modem rejected ${payload.length} bytes for mode ${mode}`);
    let len;
    while ((len = encoder.next()) > 0) take(len);
    take(encoder.stop());

    const samples = new Float32Array(leadSamples + frameSamples);
    let pos = leadSamples;
    for (const p of parts) { samples.set(p, pos); pos += p.length; }
    return { samples, leadSamples, frameSamples, mode };
  }

  function emitFrame() {
    const length = decoder.payload_length();
    const bytes = new Uint8Array(decoder.memory.buffer, decoder.payload.value, length).slice();
    const call = utf8.decode(new Uint8Array(decoder.memory.buffer, decoder.call_sign.value, 9)).trim();
    if (onFrame) onFrame({ bytes, callSign: call, mode: decoder.oper_mode() });
  }

  function feedBlock(block, count) {
    for (let offset = 0; offset < count;) {
      offset += decoder.feed(offset, count - offset);
      if (decoder.events() & DECODED_FRAME) emitFrame();
    }
  }

  // Feed captured samples (any length) into the streaming decoder; onFrame({ bytes, callSign, mode }) fires per frame.
  function push(samples) {
    const block = new Float32Array(decoder.memory.buffer, decoder.samples.value, DECODER_BLOCK);
    for (let pos = 0; pos < samples.length; pos += DECODER_BLOCK) {
      const count = Math.min(DECODER_BLOCK, samples.length - pos);
      block.fill(0);
      block.set(samples.subarray(pos, pos + count));
      feedBlock(block, count);
    }
  }

  // The decoder lags the input by a few symbols: offline, feed silence until it catches up.
  // Live mic audio keeps arriving on its own, so the app never calls this.
  function flush() {
    const block = new Float32Array(decoder.memory.buffer, decoder.samples.value, DECODER_BLOCK);
    let guard = 0;
    while (decoder.busy() > 0 && guard++ < 200) {
      block.fill(0);
      feedBlock(block, DECODER_BLOCK);
    }
  }

  return { setCallSign, encode, push, flush, rate };
}
