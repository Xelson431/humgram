import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createModem, sanitizeCallSign, callSignToBase40, base40ToCallSign, MODEM_CALLSIGN } from "../js/modem.js";
import { deriveKey, seal, open as openSealed } from "../js/crypto.js";
import {
  TYPE, TIERS, RECEIPT_MODE, RECEIPT_CAPACITY,
  buildDataFrame, buildReceipt, parseInner, Reassembler, OutgoingJob,
} from "../js/protocol.js";
import { throughChannel, RATE } from "./chansim.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const wasmBytes = (name) => fs.readFileSync(path.join(root, "vendor", "robusto", name));

function instantiate(bytes) {
  const exports = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  exports.__wasm_call_ctors();
  return exports;
}
const bytes48 = { enc: wasmBytes("encoder_48000.wasm"), dec: wasmBytes("decoder_48000.wasm") };

function endpoint(wasm = bytes48) {
  const handlers = { onFrame: null };
  const modem = createModem({
    encoder: instantiate(wasm.enc),
    decoder: instantiate(wasm.dec),
    rate: RATE,
    callSign: MODEM_CALLSIGN,
    onFrame: (frame) => { if (handlers.onFrame) handlers.onFrame(frame); },
  });
  return { modem, handlers };
}

const PASS = "correct horse battery";
let keyPromise = null;
const testKey = () => (keyPromise ||= deriveKey(PASS));

const enc = new TextEncoder();
const randBytes = (n, seed) => {
  const a = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; a[i] = x & 0xff; }
  return a;
};

// Drives an OutgoingJob between two endpoints the way the app does: seal -> modem -> channel -> open -> reassemble
// -> sealed receipt -> channel -> open -> next action. Decryption happens on the receiving side only.
async function runJob({ tier, type, payload, name = "WREN-27", scenario, seed = 1, msgId = 1000 }) {
  const key = await testKey();
  const a = endpoint();
  const b = endpoint();
  const rxb = new Reassembler();
  const job = new OutgoingJob({ msgId, type, payload, name, tierIndex: tier });
  let bFrames = [];
  let aFrames = [];
  b.handlers.onFrame = (f) => bFrames.push(f);
  a.handlers.onFrame = (f) => aFrames.push(f);
  let delivered = null;
  const modesUsed = [];
  let steps = 0;
  let undecryptable = 0;
  let wrongPreamble = 0;

  while (job.state === "active" && steps < 80) {
    const action = job.currentAction();
    if (action.kind !== "send") break;
    if (action.chunkIdx === 0) modesUsed.push(action.mode);
    const data = payload.subarray(action.offset, action.offset + action.length);
    const inner = buildDataFrame({
      type, msgId, chunkIdx: action.chunkIdx, chunkCount: action.chunkCount,
      totalLen: payload.length, name, data,
    }, action.ctLen);
    const wire = await seal(key, inner, action.capacity);
    assert.equal(wire.length, action.capacity);
    const sent = a.modem.encode(action.mode, wire);

    bFrames = [];
    b.modem.push(throughChannel(sent.samples, scenario, seed + steps * 17));
    b.modem.flush();
    const receipts = [];
    for (const f of bFrames) {
      if (f.callSign !== MODEM_CALLSIGN) wrongPreamble++;
      const plain = await openSealed(key, f.bytes, f.bytes.length);
      if (!plain) { undecryptable++; continue; }
      const frame = parseInner(plain);
      if (!frame || frame.type === TYPE.RECEIPT) continue;
      assert.equal(frame.name, name);
      const res = rxb.add(frame);
      if (res.complete) delivered = { payload: res.payload, type: res.type, name: res.name };
      receipts.push(buildReceipt(frame.msgId, res.ackNext));
    }
    let heard = null;
    for (const receipt of receipts) {
      const receiptWire = await seal(key, receipt, RECEIPT_CAPACITY);
      assert.equal(receiptWire.length, RECEIPT_CAPACITY);
      const receiptSamples = b.modem.encode(RECEIPT_MODE, receiptWire);
      aFrames = [];
      a.modem.push(throughChannel(receiptSamples.samples, scenario, seed + 400 + steps * 13));
      a.modem.flush();
      for (const f of aFrames) {
        const plain = await openSealed(key, f.bytes, f.bytes.length);
        if (!plain) continue;
        const frame = parseInner(plain);
        if (frame && frame.type === TYPE.RECEIPT && frame.msgId === msgId) heard = frame;
      }
    }
    if (heard) job.onAck(heard.nextExpected);
    else job.onTimeout();
    steps++;
  }
  return { job, delivered, steps, modesUsed, undecryptable, wrongPreamble };
}

test("call sign sanitising and base-40 round trip", () => {
  assert.equal(sanitizeCallSign("  wren-27!! "), "WREN-27");
  assert.equal(sanitizeCallSign("abcdefghijkl", "X"), "ABCDEFGHI");
  assert.equal(sanitizeCallSign("!!!", "FALLBACK"), "FALLBACK");
  assert.equal(sanitizeCallSign("big  fox"), "BIG FOX");
  for (const name of ["WREN-27", "KITE-31", "BIG FOX", "A", "ABCDEFGHI", "0/9"]) {
    assert.equal(base40ToCallSign(callSignToBase40(name)), name);
  }
  assert.throws(() => callSignToBase40("bad!"));
  assert.throws(() => callSignToBase40(""));
  assert.equal(MODEM_CALLSIGN, "HUMGRAM");
});

test("end to end: sealed short text on every tier over a clean simulated link", async () => {
  const text = enc.encode("Hello from Humgram — sealed with a passphrase.");
  for (let tier = 0; tier < TIERS.length; tier++) {
    const { job, delivered, steps, modesUsed, undecryptable, wrongPreamble } = await runJob({ tier, type: TYPE.TEXT, payload: text, scenario: "clean" });
    assert.equal(job.state, "done", `tier ${TIERS[tier].name}`);
    assert.equal(steps, 1);
    assert.equal(undecryptable, 0);
    assert.equal(wrongPreamble, 0);
    assert.equal(delivered.name, "WREN-27");
    assert.equal(delivered.type, TYPE.TEXT);
    assert.equal(new TextDecoder().decode(delivered.payload), new TextDecoder().decode(text));
    assert.equal(modesUsed[0], (1 << 5) | TIERS[tier].idx, `tier ${TIERS[tier].name} picks the shortest frame`);
  }
});

test("end to end: sealed text with a 24-byte multi-byte sender name over the clean channel", async () => {
  const name = "ÉÉÉÉ😀😀😀😀"; // 4×2 + 4×4 = 24 UTF-8 bytes (12 UTF-16 code units)
  assert.equal(enc.encode(name).length, 24);
  assert.equal(name.length, 12);
  const text = enc.encode("Named hello.");
  const { job, delivered, steps, undecryptable, wrongPreamble } = await runJob({
    tier: 2, type: TYPE.TEXT, payload: text, name, scenario: "clean", seed: 11,
  });
  assert.equal(job.state, "done");
  assert.equal(job.retries, 0);
  assert.equal(steps, 1);
  assert.equal(undecryptable, 0);
  assert.equal(wrongPreamble, 0);
  assert.equal(delivered.name, name);
  assert.equal(new TextDecoder().decode(delivered.payload), "Named hello.");
});

test("end to end: sealed photo-sized binary through noisy rooms, no retries needed", async () => {
  const payload = randBytes(9000, 77);
  const cases = [
    { tier: 0, scenario: "room_10", seed: 21 },
    { tier: 1, scenario: "room_10", seed: 21 },
    { tier: 2, scenario: "room_10", seed: 21 },
    { tier: 3, scenario: "room_10", seed: 21 },
    { tier: 4, scenario: "room", seed: 9 },
  ];
  for (const { tier, scenario, seed } of cases) {
    const { job, delivered, steps, modesUsed } = await runJob({ tier, type: TYPE.PHOTO, payload, scenario, seed });
    assert.equal(job.state, "done", `tier ${TIERS[tier].name} on ${scenario}: ${steps} steps`);
    assert.equal(delivered.type, TYPE.PHOTO);
    assert.equal(delivered.name, "WREN-27");
    assert.deepEqual([...delivered.payload], [...payload]);
    assert.equal(job.retries, 0, `tier ${TIERS[tier].name} needed no retries on ${scenario}`);
    assert.ok(modesUsed[0] !== undefined);
    if (tier >= 1) assert.ok(modesUsed[0] > ((4 << 5) | TIERS[tier].idx), "photo uses a longer frame than a 32-symbol one");
  }
});

test("end to end: voice-note payload (format byte + audio bytes) on the Fast tier over room_10", async () => {
  const audio = randBytes(3500, 5);
  const payload = new Uint8Array(1 + audio.length);
  payload[0] = 1; // audio/webm
  payload.set(audio, 1);
  const { job, delivered, steps } = await runJob({ tier: 2, type: TYPE.VOICE, payload, scenario: "room_10", seed: 33 });
  assert.equal(job.state, "done", `${steps} steps`);
  assert.equal(delivered.type, TYPE.VOICE);
  assert.deepEqual([...delivered.payload], [...payload]);
  assert.equal(job.retries, 0);
});

test("end to end: Safe tier pushes sealed text through the harsh channel (retries allowed)", async () => {
  const text = enc.encode("When the room is loud, the link steps down and tries again.");
  const { job, delivered, steps, modesUsed } = await runJob({ tier: 0, type: TYPE.TEXT, payload: text, scenario: "harsh", seed: 5 });
  assert.equal(job.state, "done", `finished in ${steps} steps`);
  assert.equal(new TextDecoder().decode(delivered.payload), new TextDecoder().decode(text));
  assert.ok(steps >= 1 && steps <= 12);
  assert.ok(modesUsed.every((m) => m === modesUsed[0]), "stays on the Safe tier");
});

test("without the passphrase a frame cannot be opened; a tampered frame cannot be opened", async () => {
  const key = await testKey();
  const otherKey = await deriveKey("another passphrase", { iterations: 1000 });
  const capacity = 256; // 4 symbols on Standard (64 B/sym)
  const mode = (1 << 5) | 10;
  const data = enc.encode("secret hello");
  const inner = buildDataFrame({ type: TYPE.TEXT, msgId: 5, chunkIdx: 0, chunkCount: 1, totalLen: data.length, name: "WREN-27", data }, capacity - 28);
  const wire = await seal(key, inner, capacity);

  const tx = endpoint();
  const rx = endpoint();
  let frames = [];
  rx.handlers.onFrame = (f) => frames.push(f);

  // plain transmission
  tx.modem.push; // (tx only encodes)
  const sent = tx.modem.encode(mode, wire);
  rx.modem.push(throughChannel(sent.samples, "clean", 3));
  rx.modem.flush();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].bytes.length, capacity);
  assert.equal(await openSealed(otherKey, frames[0].bytes, capacity), null, "wrong passphrase opens nothing");
  const opened = await openSealed(key, frames[0].bytes, capacity);
  assert.ok(opened);
  assert.equal(new TextDecoder().decode(parseInner(opened).data), "secret hello");

  // tampered ciphertext at the sender: modem still decodes a frame, decryption must fail
  const tampered = wire.slice();
  tampered[40] ^= 0x01;
  const sentBad = tx.modem.encode(mode, tampered);
  frames = [];
  rx.modem.push(throughChannel(sentBad.samples, "clean", 4));
  rx.modem.flush();
  if (frames.length) assert.equal(await openSealed(key, frames[0].bytes, capacity), null, "tampered frame must not open");
});

test("receipts are sealed too: wrong key cannot open them", async () => {
  const key = await testKey();
  const otherKey = await deriveKey("another passphrase", { iterations: 1000 });
  const wire = await seal(key, buildReceipt(0xabcdef, 4), RECEIPT_CAPACITY);
  assert.equal(wire.length, RECEIPT_CAPACITY);
  assert.equal(await openSealed(otherKey, wire, RECEIPT_CAPACITY), null);
  const frame = parseInner(await openSealed(key, wire, RECEIPT_CAPACITY));
  assert.equal(frame.type, TYPE.RECEIPT);
  assert.equal(frame.msgId, 0xabcdef);
  assert.equal(frame.nextExpected, 4);
});

test("44100 Hz modules round trip too", async () => {
  const key = await testKey();
  const wasm = { enc: wasmBytes("encoder_44100.wasm"), dec: wasmBytes("decoder_44100.wasm") };
  const ep = endpoint(wasm);
  const got = [];
  ep.handlers.onFrame = (f) => got.push(f);
  const data = enc.encode("forty-four one");
  const capacity = 128; // 4 symbols on Safe (32 B/sym)
  const mode = (1 << 5) | 4;
  const inner = buildDataFrame({ type: TYPE.TEXT, msgId: 8, chunkIdx: 0, chunkCount: 1, totalLen: data.length, name: "KITE-31", data }, capacity - 28);
  const wire = await seal(key, inner, capacity);
  const sent = ep.modem.encode(mode, wire);
  const padded = new Float32Array(1000 + sent.samples.length + 44100 / 2);
  padded.set(sent.samples, 1000);
  ep.modem.push(padded);
  ep.modem.flush();
  assert.equal(got.length, 1);
  const plain = await openSealed(key, got[0].bytes, capacity);
  const frame = parseInner(plain);
  assert.equal(frame.name, "KITE-31");
  assert.equal(new TextDecoder().decode(frame.data), "forty-four one");
});
