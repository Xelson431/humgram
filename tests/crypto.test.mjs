import test from "node:test";
import assert from "node:assert/strict";
import {
  KDF_ITERATIONS, MIN_PASSPHRASE, IV_LEN, TAG_LEN,
  deriveKey, seal, open, forgetKeys,
} from "../js/crypto.js";
import {
  TYPE, RECEIPT_CAPACITY, buildInner, buildReceipt, parseInner,
} from "../js/protocol.js";

const PASS = "correct horse battery";
const FAST = { iterations: 1000 }; // KDF cost is tested separately; keep the round-trip tests quick

test("KDF defaults follow OWASP and reject short passphrases", async () => {
  assert.equal(KDF_ITERATIONS, 600000);
  await assert.rejects(() => deriveKey("short", FAST));
  await assert.rejects(() => deriveKey("", FAST));
  assert.equal(MIN_PASSPHRASE, 8);
  // real 600k derivation works, is cached, and two derivations of the same passphrase agree
  const t0 = performance.now();
  const k1 = await deriveKey(PASS);
  const t1 = performance.now();
  const k2 = await deriveKey(PASS);
  assert.ok(k1 instanceof CryptoKey);
  assert.equal(k1, k2, "second call returns the cached key");
  assert.ok(t2ok(t1 - t0), `600k PBKDF2 took ${(t1 - t0).toFixed(0)} ms`);
  const wire = await seal(k1, new Uint8Array(40).fill(5), 40 + IV_LEN + TAG_LEN);
  const fresh = await deriveKey(PASS + "!", {}); // different passphrase, real iterations
  assert.equal(await open(fresh, wire, wire.length), null, "wrong passphrase cannot open");
  assert.deepEqual([...(await open(k1, wire, wire.length))], new Array(40).fill(5));
  forgetKeys();
});
function t2ok(ms) { return ms >= 0 && ms < 5000; }

test("seal / open round trip, fresh IVs, exact capacity", async () => {
  const key = await deriveKey(PASS, FAST);
  const capacity = 256;
  const plain = new Uint8Array(capacity - IV_LEN - TAG_LEN).map((_, i) => (i * 31) & 0xff);
  const w1 = await seal(key, plain, capacity);
  const w2 = await seal(key, plain, capacity);
  assert.equal(w1.length, capacity);
  assert.notDeepEqual(w1.subarray(0, IV_LEN), w2.subarray(0, IV_LEN), "fresh random IV per frame");
  assert.notDeepEqual([...w1], [...w2]);
  assert.deepEqual([...(await open(key, w1, capacity))], [...plain]);
  // capacity mismatch is refused before touching the cipher
  await assert.rejects(() => seal(key, plain, capacity + 1));
  assert.equal(await open(key, w1, capacity - 1), null);
  assert.equal(await open(key, w1.subarray(0, 100), 100), null);
});

test("tampering anywhere in the frame fails authentication", async () => {
  const key = await deriveKey(PASS, FAST);
  const capacity = 128;
  const plain = new Uint8Array(capacity - IV_LEN - TAG_LEN).fill(7);
  const wire = await seal(key, plain, capacity);
  for (const pos of [0, 5, IV_LEN, 40, capacity - 17, capacity - 1]) {
    const bad = wire.slice();
    bad[pos] ^= 0x01;
    assert.equal(await open(key, bad, capacity), null, `flip at ${pos} must fail`);
  }
  // truncating the tag or extending the frame fails too
  assert.equal(await open(key, wire.subarray(0, capacity - 1), capacity - 1), null);
  const longer = new Uint8Array(capacity + 1); longer.set(wire);
  assert.equal(await open(key, longer, longer.length), null);
});

test("sealed receipts fit the 48-byte receipt frame", async () => {
  const key = await deriveKey(PASS, FAST);
  const wire = await seal(key, buildReceipt(0xfeedbeef, 2), RECEIPT_CAPACITY);
  assert.equal(wire.length, 48);
  const plain = await open(key, wire, RECEIPT_CAPACITY);
  const frame = parseInner(plain);
  assert.equal(frame.type, TYPE.RECEIPT);
  assert.equal(frame.msgId, 0xfeedbeef);
  assert.equal(frame.nextExpected, 2);
});

test("a sealed data frame decrypts back to the same inner frame", async () => {
  const key = await deriveKey(PASS, FAST);
  const capacity = 1024;
  const ctLen = capacity - IV_LEN - TAG_LEN;
  const data = new TextEncoder().encode("voice or words, nobody in the room can read this");
  const inner = buildInner({ type: TYPE.TEXT, msgId: 77, chunkIdx: 1, chunkCount: 3, totalLen: 400, name: "WREN-27", data }, ctLen);
  const wire = await seal(key, inner, capacity);
  const plain = await open(key, wire, capacity);
  assert.deepEqual([...plain], [...inner]);
  const frame = parseInner(plain);
  assert.equal(frame.msgId, 77);
  assert.equal(frame.chunkIdx, 1);
  assert.equal(frame.name, "WREN-27");
  assert.equal(new TextDecoder().decode(frame.data), new TextDecoder().decode(data));
});
