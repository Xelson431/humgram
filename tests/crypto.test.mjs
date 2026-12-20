import test from "node:test";
import assert from "node:assert/strict";
import { createHash, pbkdf2Sync } from "node:crypto";
import {
  KDF_ITERATIONS, KDF_SALT, MIN_PASSPHRASE, IV_LEN, TAG_LEN,
  deriveKey, deriveRoomKey, seal, open, forgetKeys,
} from "../js/crypto.js";
import {
  TYPE, RECEIPT_CAPACITY, buildInner, buildReceipt, parseInner,
} from "../js/protocol.js";

const PASS = "correct horse battery";
const ROOM = "abandon ability able about above absent";
const OTHER_ROOM = "zoo zone zero zebra youth young";
const FAST = { iterations: 1000 }; // KDF cost is tested separately; keep the round-trip tests quick

// Independent OpenSSL reference for the expected 64 PBKDF2 bytes: key = [0..31], hidden tail = [32..63].
const referenceBits = (code, iterations = FAST.iterations) => pbkdf2Sync(code, KDF_SALT, iterations, 64, "sha256");
const domainHex = (prefix, tail, chars) => createHash("sha256")
  .update(Buffer.concat([Buffer.from(prefix, "utf8"), tail])).digest("hex").slice(0, chars);

test("KDF defaults follow OWASP and reject short passphrases", async () => {
  assert.equal(KDF_ITERATIONS, 600000);
  assert.equal(KDF_SALT, "humgram/v2 passphrase");
  assert.equal(MIN_PASSPHRASE, 8);
  await assert.rejects(() => deriveKey("short", FAST), /at least 8/);
  await assert.rejects(() => deriveKey("", FAST), /at least 8/);
  await assert.rejects(() => deriveKey("short"), /at least 8/); // checked before any KDF work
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

test("deriveRoomKey returns key, 4-hex badge and 16-hex roomId from one 64-byte PBKDF2", async () => {
  const r = await deriveRoomKey(ROOM, FAST);
  assert.ok(r.key instanceof CryptoKey);
  assert.deepEqual(Object.keys(r).sort(), ["badge", "key", "roomId"]);
  assert.match(r.badge, /^[0-9a-f]{4}$/);
  assert.match(r.roomId, /^[0-9a-f]{16}$/);
  // matches the spec formulas computed independently over PBKDF2(bytes[32..63])
  const tail = referenceBits(ROOM).subarray(32);
  assert.equal(r.badge, domainHex("humgram/v2 room badge", tail, 4));
  assert.equal(r.roomId, domainHex("humgram/v2 room id", tail, 16));
  // domain separation: the badge is not a prefix of the roomId hash
  assert.notEqual(r.badge, r.roomId.slice(0, 4));
  // no raw tail bytes are exposed as values, and the key cannot be exported
  for (const value of Object.values(r)) {
    assert.ok(!(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value) && !(value instanceof Uint8Array));
  }
  const visible = `${JSON.stringify(r)}${r.badge}${r.roomId}`;
  assert.ok(!visible.includes(tail.toString("hex").slice(0, 16)), "no tail bytes in the returned object");
  await assert.rejects(() => globalThis.crypto.subtle.exportKey("raw", r.key), { name: /^InvalidAccess/ });
  // this layer takes any string; the passphrase length rule stays on deriveKey
  assert.ok((await deriveRoomKey("short", FAST)).key instanceof CryptoKey);
  assert.ok((await deriveRoomKey("", FAST)).key instanceof CryptoKey);
  await assert.rejects(() => deriveKey("short", FAST), /at least 8/);
  await assert.rejects(() => deriveRoomKey(null, FAST), TypeError);
});

test("legacy deriveKey and deriveRoomKey agree on the first 32 PBKDF2 bytes", async () => {
  const legacy = await deriveKey(ROOM, FAST);
  const room = await deriveRoomKey(ROOM, FAST);
  const plain = new Uint8Array(64).map((_, i) => (i * 7) & 0xff);
  const roundTrip = async (sealKey, openKey) => {
    const wire = await seal(sealKey, plain, 64 + IV_LEN + TAG_LEN);
    assert.deepEqual([...(await open(openKey, wire, wire.length))], [...plain]);
    return wire;
  };
  const wire = await roundTrip(room.key, legacy); // seal with room key, open with legacy key
  await roundTrip(legacy, room.key); // seal with legacy key, open with room key
  // independent check: the key is exactly PBKDF2 bytes[0..31] imported as AES-GCM
  const expected = await globalThis.crypto.subtle.importKey(
    "raw", referenceBits(ROOM).subarray(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
  assert.deepEqual([...(await open(expected, wire, wire.length))], [...plain]);
  // a different room code derives a different key
  const other = await deriveRoomKey(OTHER_ROOM, FAST);
  assert.equal(await open(other.key, wire, wire.length), null);
});

test("badge and roomId are deterministic per canonical code and differ for another code", async () => {
  const a1 = await deriveRoomKey(ROOM, FAST);
  const a2 = await deriveRoomKey(ROOM, FAST);
  const b = await deriveRoomKey(OTHER_ROOM, FAST);
  assert.equal(a1.badge, a2.badge);
  assert.equal(a1.roomId, a2.roomId);
  assert.notEqual(a1.key, a2.key, "non-default derivations are not cached");
  assert.notEqual(a1.badge, b.badge);
  assert.notEqual(a1.roomId, b.roomId);
  // this layer is exact-string: rooms.js must hand over the canonical code
  const upper = await deriveRoomKey(ROOM.toUpperCase(), FAST);
  assert.notEqual(upper.badge, a1.badge);
  assert.notEqual(upper.roomId, a1.roomId);
  // other iteration counts are not cached either and give their own output
  const slower = await deriveRoomKey(ROOM, { iterations: 2000 });
  assert.notEqual(slower.roomId, a1.roomId);
  assert.notEqual(slower.badge, a1.badge);
});

test("default-iteration room derivation is cached until forgetKeys()", async () => {
  forgetKeys();
  const p1 = deriveRoomKey(ROOM);
  const p2 = deriveRoomKey(ROOM);
  assert.equal(p1, p2, "same promise while cached");
  const t0 = performance.now();
  const r1 = await p1;
  assert.ok(t2ok(performance.now() - t0), "real 600k derivation works");
  const r2 = await p2;
  assert.equal(r1, r2);
  assert.match(r1.badge, /^[0-9a-f]{4}$/);
  assert.match(r1.roomId, /^[0-9a-f]{16}$/);
  // once settled, default-iteration calls still hit the cached derivation and reuse the same result object
  assert.equal(await deriveRoomKey(ROOM), r1, "same cached result object while cached");
  // legacy deriveKey shares the cached derivation (no second PBKDF2)
  assert.equal(await deriveKey(ROOM), r1.key);
  // non-default iterations bypass the cache but stay deterministic
  const fast1 = deriveRoomKey(ROOM, FAST);
  const fast2 = deriveRoomKey(ROOM, FAST);
  assert.notEqual(fast1, fast2);
  assert.equal((await fast1).badge, (await fast2).badge);
  forgetKeys();
  const p3 = deriveRoomKey(ROOM);
  assert.notEqual(p3, p1, "forgetKeys() drops the cache");
  const r3 = await p3;
  assert.notEqual(r3, r1);
  assert.notEqual(r3.key, r1.key);
  assert.equal(r3.badge, r1.badge);
  assert.equal(r3.roomId, r1.roomId);
  forgetKeys();
});
