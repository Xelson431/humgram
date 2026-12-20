import test from "node:test";
import assert from "node:assert/strict";
import {
  TYPE, INNER_HEADER_LEN, NAME_MAX, WIRE_OVERHEAD, FRAME_OVERHEAD, MAX_TOTAL, RECEIPT_MODE, RECEIPT_CAPACITY, RECEIPT_CT_LEN,
  AUDIO_FORMATS, audioFormatForMime, TIERS, START_TIER, SYMBOL_STEPS,
  frameDuration, symbolsFor, modeFor, planMessage, estimateSeconds, tierKbps,
  buildInner, buildDataFrame, buildReceipt, parseInner, cleanDisplayName,
  Reassembler, OutgoingJob, LinkTier, formatSeconds, formatVoiceDuration,
} from "../js/protocol.js";

const enc = new TextEncoder();
const bytes = (text) => enc.encode(text);

test("layout constants add up and a receipt fits its 4-symbol frame", () => {
  assert.equal(FRAME_OVERHEAD, 47);
  assert.equal(RECEIPT_MODE, 32);
  assert.equal(RECEIPT_CAPACITY, 48);
  assert.equal(RECEIPT_CT_LEN, 20);
  assert.ok(INNER_HEADER_LEN < RECEIPT_CT_LEN);
  assert.ok(WIRE_OVERHEAD === 28);
  assert.equal(SYMBOL_STEPS[0], 4);
  assert.equal(START_TIER, 2);
  assert.equal(TIERS[START_TIER].name, "Fast");
  const receipt = parseInner(buildReceipt(0xdeadbeef, 3));
  assert.equal(receipt.type, TYPE.RECEIPT);
  assert.equal(receipt.msgId, 0xdeadbeef);
  assert.equal(receipt.nextExpected, 3);
});

test("inner frame round trip for text, photo and voice", () => {
  const data = bytes("hello over sound");
  const inner = buildInner({ type: TYPE.TEXT, msgId: 7, chunkIdx: 2, chunkCount: 5, totalLen: 5000, name: "WREN-27", data }, 120);
  assert.equal(inner.length, 120);
  const f = parseInner(inner);
  assert.equal(f.type, TYPE.TEXT);
  assert.equal(f.msgId, 7);
  assert.equal(f.chunkIdx, 2);
  assert.equal(f.chunkCount, 5);
  assert.equal(f.chunkLen, data.length);
  assert.equal(f.totalLen, 5000);
  assert.equal(f.name, "WREN-27");
  assert.deepEqual([...f.data], [...data]);

  const voice = buildDataFrame({ type: TYPE.VOICE, msgId: 9, chunkIdx: 0, chunkCount: 1, totalLen: 4, name: "", data: new Uint8Array([1, 2, 3, 4]) }, 64);
  const vf = parseInner(voice);
  assert.equal(vf.type, TYPE.VOICE);
  assert.equal(vf.name, "");
  assert.deepEqual([...vf.data], [1, 2, 3, 4]);
});

test("parseInner rejects malformed inner frames", () => {
  const good = buildInner({ type: TYPE.PHOTO, msgId: 1, chunkIdx: 0, chunkCount: 1, totalLen: 3, name: "KITE", data: new Uint8Array([9, 9, 9]) }, 80);
  const mutate = (fn) => { const b = good.slice(); fn(b); return parseInner(b); };
  assert.equal(mutate((b) => { b[0] = 0; }), null);
  assert.equal(mutate((b) => { b[2] = 1; }), null);
  assert.equal(mutate((b) => { b[3] = 9; }), null);
  assert.equal(mutate((b) => { b[16] = 200; }), null); // name too long
  assert.equal(mutate((b) => { new DataView(b.buffer).setUint16(12, 60, true); }), null); // chunkLen beyond bytes
  assert.equal(mutate((b) => { new DataView(b.buffer).setUint16(8, 1, true); }), null); // chunkIdx >= chunkCount
  assert.equal(mutate((b) => { new DataView(b.buffer).setUint16(10, 0, true); }), null);
  assert.equal(mutate((b) => { new DataView(b.buffer).setUint16(14, 2, true); }), null); // chunkLen > totalLen
  assert.equal(parseInner(good.subarray(0, 12)), null);
  assert.equal(parseInner(new Uint8Array(0)), null);
  assert.equal(parseInner(null), null);
  // receipt with extra data is not a receipt
  const receipt = buildReceipt(1, 1);
  const bad = receipt.slice(); new DataView(bad.buffer).setUint16(12, 1, true);
  assert.equal(parseInner(bad), null);
  // build rejects names over 24 UTF-8 bytes, accepts exactly 24
  const name24 = "é".repeat(12); // 24 bytes, 12 UTF-16 code units
  const accepted = buildInner({ type: TYPE.TEXT, msgId: 1, chunkIdx: 0, chunkCount: 1, totalLen: 3, name: name24, data: new Uint8Array(3) }, 80);
  assert.equal(parseInner(accepted).name, name24);
  assert.throws(() => buildInner({ type: TYPE.TEXT, msgId: 1, chunkIdx: 0, chunkCount: 1, totalLen: 3, name: "A".repeat(25), data: new Uint8Array(3) }, 80));
  assert.throws(() => buildInner({ type: TYPE.TEXT, msgId: 1, chunkIdx: 0, chunkCount: 1, totalLen: 3, name: "é".repeat(12) + "a", data: new Uint8Array(3) }, 80));
  assert.throws(() => buildInner({ type: TYPE.TEXT, msgId: 1, chunkIdx: 0, chunkCount: 1, totalLen: 3, name: "A", data: new Uint8Array(3) }, 10));
});

test("NAME_MAX is 24 UTF-8 bytes; planner, buildInner and OutgoingJob agree on the boundary", () => {
  assert.equal(NAME_MAX, 24);
  const name24 = "ÉÉÉÉ😀😀😀😀"; // 4×2 + 4×4 = 24 UTF-8 bytes
  assert.equal(name24.length, 12); // UTF-16 code units — .length must not be used for capacity
  assert.equal(bytes(name24).length, 24);
  const payload = bytes("tiny");

  const plan24 = planMessage(2, payload.length, 24);
  assert.equal(plan24.nameLen, 24);
  assert.equal(plan24.count, 1);
  assert.equal(plan24.chunks[0].capacityBytes, plan24.chunks[0].capacity - FRAME_OVERHEAD - 24);
  assert.equal(planMessage(2, payload.length, 12).chunks[0].capacityBytes, plan24.chunks[0].capacityBytes + 12);
  assert.throws(() => planMessage(2, payload.length, 25), /out of range/);

  const job24 = new OutgoingJob({ msgId: 50, type: TYPE.TEXT, payload, name: name24, tierIndex: 2 });
  assert.equal(job24.nameLen, 24);
  assert.equal(job24.plan.nameLen, 24);
  assert.equal(job24.plan.chunks[0].capacityBytes, job24.plan.chunks[0].capacity - FRAME_OVERHEAD - 24);
  assert.throws(() => new OutgoingJob({ msgId: 51, type: TYPE.TEXT, payload, name: "é".repeat(12) + "a", tierIndex: 2 }), /exceeds 24/);

  // UTF-16 trap: .length is 13 but UTF-8 bytes are 25, so every entry point rejects it.
  const trap = "😀".repeat(6) + "a";
  assert.equal(trap.length, 13);
  assert.equal(bytes(trap).length, 25);
  assert.throws(() => planMessage(2, payload.length, bytes(trap).length), /out of range/);
  assert.throws(() => new OutgoingJob({ msgId: 52, type: TYPE.TEXT, payload, name: trap, tierIndex: 2 }), /exceeds 24/);
  assert.throws(() => buildInner({ type: TYPE.TEXT, msgId: 1, chunkIdx: 0, chunkCount: 1, totalLen: payload.length, name: trap, data: payload }, 120));

  const inner = buildInner({ type: TYPE.TEXT, msgId: 53, chunkIdx: 0, chunkCount: 1, totalLen: payload.length, name: name24, data: payload }, 120);
  assert.equal(parseInner(inner).name, name24);
});

test("OutgoingJob: step-down re-plan keeps the UTF-8 byte name length", () => {
  const name = "é".repeat(12); // 24 bytes, 12 UTF-16 code units
  const payload = new Uint8Array(24000);
  const job = new OutgoingJob({ msgId: 60, type: TYPE.PHOTO, payload, name, tierIndex: 2 });
  assert.equal(job.plan.count, 2);
  assert.equal(job.plan.nameLen, 24);
  assert.equal(job.onAck(1).chunkIdx, 1);
  job.onTimeout();
  const action = job.onTimeout();
  assert.equal(action.degraded, true);
  assert.equal(job.tier, 1);
  assert.equal(action.chunkIdx, 0);
  assert.equal(job.plan.tier, 1);
  assert.equal(job.plan.nameLen, 24);
  assert.equal(job.plan.chunks[0].capacityBytes, job.plan.chunks[0].capacity - FRAME_OVERHEAD - 24);
});

test("cleanDisplayName strips Cc/Cf, trims, measures UTF-8 bytes and flags tooLong", () => {
  assert.deepEqual(cleanDisplayName("  wren-27  "), { name: "wren-27", bytes: 7, tooLong: false });
  assert.deepEqual(cleanDisplayName("Wren-27"), { name: "Wren-27", bytes: 7, tooLong: false }); // no case changes
  assert.deepEqual(cleanDisplayName("\u0007KITE\u200B-31\u0000"), { name: "KITE-31", bytes: 7, tooLong: false });
  assert.deepEqual(cleanDisplayName(" \u0007 "), { name: "", bytes: 0, tooLong: false }); // Guest is caller-side
  assert.deepEqual(cleanDisplayName(""), { name: "", bytes: 0, tooLong: false });
  assert.deepEqual(cleanDisplayName(null), { name: "", bytes: 0, tooLong: false });
  assert.deepEqual(cleanDisplayName(undefined), { name: "", bytes: 0, tooLong: false });
  assert.equal(cleanDisplayName(" 42 ").name, "42");
  // 24-byte boundary with multi-byte chars: 12 × 2-byte 'é' = 24 bytes, .length 12
  assert.deepEqual(cleanDisplayName("é".repeat(12)), { name: "é".repeat(12), bytes: 24, tooLong: false });
  assert.deepEqual(cleanDisplayName("é".repeat(12) + "a"), { name: "é".repeat(12) + "a", bytes: 25, tooLong: true });
  // UTF-16 trap: 13 code units, 25 UTF-8 bytes
  const trap = "😀".repeat(6) + "a";
  assert.equal(trap.length, 13);
  assert.deepEqual(cleanDisplayName(trap), { name: trap, bytes: 25, tooLong: true });
  // emoji boundary: 6 × 4 = 24 fits, 7 × 4 = 28 too long
  assert.equal(cleanDisplayName("😀".repeat(6)).bytes, 24);
  assert.equal(cleanDisplayName("😀".repeat(6)).tooLong, false);
  assert.equal(cleanDisplayName("😀".repeat(7)).bytes, 28);
  assert.equal(cleanDisplayName("😀".repeat(7)).tooLong, true);
});

test("symbolsFor / modeFor pick the smallest frame that fits", () => {
  assert.equal(symbolsFor(80, 1), 4);
  assert.equal(symbolsFor(80, 320), 4);
  assert.equal(symbolsFor(80, 321), 8);
  assert.equal(symbolsFor(132, 132 * 128 + 1), 256);
  assert.throws(() => symbolsFor(32, 32 * 256 + 1));
  assert.equal(modeFor(64, 10, 100), 42); // 4 symbols, QAM16 8/16
  assert.equal(modeFor(156, 19, 156 * 100 + 1), (6 << 5) | 19); // 128 symbols, QAM64 13/16
  assert.ok(Math.abs(frameDuration(4) - 8 * 41 / 300) < 1e-9);
});

test("planMessage: short text uses one 4-symbol frame on every tier", () => {
  const text = bytes("Hello from Humgram — carried by sound!");
  for (let tier = 0; tier < TIERS.length; tier++) {
    const plan = planMessage(tier, text.length, 7);
    assert.equal(plan.count, 1);
    const c = plan.chunks[0];
    assert.equal(c.symbols, 4);
    assert.equal(c.mode, (1 << 5) | TIERS[tier].idx);
    assert.equal(c.length, text.length);
    assert.equal(c.capacity, 4 * TIERS[tier].pps);
    assert.equal(c.ctLen, c.capacity - WIRE_OVERHEAD);
    assert.ok(c.ctLen >= INNER_HEADER_LEN + 1 + 7 + text.length);
    assert.ok(Math.abs(plan.seconds - (frameDuration(4) + 1.25)) < 1e-9);
    assert.ok(Math.abs(estimateSeconds(tier, text.length, 7) - plan.seconds) < 1e-9);
  }
});

test("planMessage: full chunks fill frames exactly and sizes add up", () => {
  for (let tier = 0; tier < TIERS.length; tier++) {
    const t = TIERS[tier];
    for (const total of [1, 50, 500, 1500, 4000, 9000, 25000, 60000]) {
      for (const nameLen of [0, 6, NAME_MAX]) {
        const plan = planMessage(tier, total, nameLen);
        let off = 0;
        for (const c of plan.chunks) {
          assert.equal(c.offset, off);
          assert.equal(c.count, plan.count);
          assert.equal(c.index >= 0 && c.index < plan.count, true);
          assert.ok(c.length <= c.capacityBytes, "chunk fits its frame");
          assert.equal(c.capacity, c.symbols * t.pps);
          assert.equal(c.capacityBytes, c.capacity - FRAME_OVERHEAD - nameLen);
          assert.equal(c.mode, (Math.log2(c.symbols / 2) << 5) | t.idx);
          assert.ok(c.ctLen >= INNER_HEADER_LEN + 1 + nameLen + c.length);
          off += c.length;
        }
        assert.equal(off, total);
        assert.equal(plan.count, plan.chunks.length);
        for (let i = 0; i < plan.count - 1; i++) assert.equal(plan.chunks[i].length, plan.chunks[i].capacityBytes);
        const expected = plan.chunks.reduce((s, c) => s + c.duration + 1.25, 0);
        assert.ok(Math.abs(plan.seconds - expected) < 1e-9);
      }
    }
  }
});

test("planMessage: optimizer picks faster splits instead of one oversized frame", () => {
  // 6 KB on Fast (80 B/sym): one 128-symbol frame would take 19.3 s; a 64-symbol frame + a 16-symbol frame
  // takes 9.29 + 2.73 + 2.5 = 14.5 s, so the planner must pick that.
  const fast = planMessage(2, 6000, 7);
  assert.equal(fast.count, 2);
  assert.deepEqual(fast.chunks.map((c) => c.symbols), [64, 16]);
  assert.equal(fast.chunks[0].length, 64 * 80 - FRAME_OVERHEAD - 7);
  assert.equal(fast.chunks[1].length, 6000 - fast.chunks[0].length);
  assert.ok(Math.abs(fast.seconds - (frameDuration(64) + frameDuration(16) + 2.5)) < 1e-9);

  // 1 KB on Fast fits one 16-symbol frame (2.73 s + receipt) rather than two 8-symbol frames.
  const small = planMessage(2, 1000, 7);
  assert.equal(small.count, 1);
  assert.equal(small.chunks[0].symbols, 16);

  // 10.2 KB is just over a 128-symbol frame's capacity on Fast: planner adds a tiny 4-symbol frame + receipt
  // instead of paying for a 256-symbol frame.
  const over = planMessage(2, 10200, 7);
  assert.deepEqual(over.chunks.map((c) => c.symbols), [128, 4]);
  assert.ok(over.seconds < frameDuration(256) + 1.25);
});

test("planMessage: edge cases and ordering", () => {
  assert.equal(planMessage(1, 0, 0).count, 1);
  assert.equal(planMessage(1, 0, 0).chunks[0].length, 0);
  assert.throws(() => planMessage(1, -1));
  assert.throws(() => planMessage(1, MAX_TOTAL + 1));
  assert.throws(() => planMessage(1, 10, NAME_MAX + 1));
  assert.throws(() => planMessage(99, 10));
  // faster tiers are never slower for the same payload
  for (const total of [60, 2000, 9000, 30000]) {
    for (let t = 1; t < TIERS.length; t++) {
      assert.ok(estimateSeconds(t, total, 6) <= estimateSeconds(t - 1, total, 6) + 1e-9, `tier ${t} vs ${t - 1} for ${total}`);
    }
  }
  const rates = TIERS.map((_, t) => tierKbps(t));
  for (let t = 1; t < rates.length; t++) assert.ok(rates[t] > rates[t - 1], `rate ${t} > ${t - 1}`);
  assert.ok(rates[0] > 1.4 && rates[0] < 2.0, `Safe ${rates[0]}`);
  assert.ok(rates[2] > 4.0 && rates[2] < 4.7, `Fast ${rates[2]}`);
  assert.ok(rates[4] > 8.0 && rates[4] < 9.2, `Ludicrous ${rates[4]}`);
});

test("Reassembler: in-order chunks, duplicates and lost receipts", () => {
  const r = new Reassembler();
  const p = [bytes("aaaa"), bytes("bbbbbb"), bytes("cc")];
  const mk = (i) => ({ type: TYPE.TEXT, msgId: 99, chunkIdx: i, chunkCount: 3, totalLen: 12, name: "WREN-27", data: p[i] });
  let res = r.add(mk(0));
  assert.deepEqual({ ackNext: res.ackNext, complete: res.complete }, { ackNext: 1, complete: false });
  assert.equal(r.progress(99).next, 1);
  assert.equal(r.progress(99).bytes, 4);

  res = r.add(mk(0)); // duplicate of chunk 0 (receipt was lost)
  assert.deepEqual({ ackNext: res.ackNext, complete: res.complete }, { ackNext: 1, complete: false });

  res = r.add(mk(1));
  assert.equal(res.ackNext, 2);
  res = r.add(mk(2));
  assert.equal(res.complete, true);
  assert.equal(res.type, TYPE.TEXT);
  assert.equal(res.name, "WREN-27");
  assert.equal(new TextDecoder().decode(res.payload), "aaaabbbbbbcc");
  assert.equal(res.ackNext, 3);
  assert.equal(r.progress(99), null);

  res = r.add(mk(2)); // duplicate after completion: no second completion, receipt still says all 3 here
  assert.equal(res.complete, false);
  assert.equal(res.duplicate, true);
  assert.equal(res.ackNext, 3);
});

test("Reassembler: missing start, out-of-order storage and restart on chunk 0", () => {
  const r = new Reassembler();
  const mk = (msgId, i, count, total, data, name = "KITE") => ({ type: TYPE.PHOTO, msgId, chunkIdx: i, chunkCount: count, totalLen: total, name, data });
  let res = r.add(mk(7, 1, 2, 4, bytes("BB")));
  assert.equal(res.missingStart, true);
  assert.equal(res.ackNext, 0);
  res = r.add(mk(7, 0, 2, 4, bytes("AA"), "WREN-27"));
  assert.equal(res.ackNext, 1);
  res = r.add(mk(7, 1, 2, 4, bytes("BB"), "WREN-27"));
  assert.equal(res.complete, true);
  assert.equal(res.name, "WREN-27");
  assert.equal(new TextDecoder().decode(res.payload), "AABB");

  const q = new Reassembler();
  res = q.add(mk(9, 0, 3, 6, bytes("AA")));
  assert.deepEqual({ ackNext: res.ackNext, complete: res.complete }, { ackNext: 1, complete: false });
  res = q.add(mk(9, 2, 3, 6, bytes("CC")));
  assert.deepEqual({ ackNext: res.ackNext, complete: res.complete }, { ackNext: 1, complete: false });
  res = q.add(mk(9, 1, 3, 6, bytes("BB")));
  assert.equal(res.complete, true);
  assert.equal(new TextDecoder().decode(res.payload), "AABBCC");

  res = r.add(mk(8, 0, 3, 9, bytes("111")));
  assert.equal(res.ackNext, 1);
  res = r.add(mk(8, 1, 3, 9, bytes("222")));
  assert.equal(res.ackNext, 2);
  res = r.add(mk(8, 0, 2, 6, bytes("11"))); // sender restarted after a tier change: new layout
  assert.equal(res.ackNext, 1);
  res = r.add(mk(8, 1, 2, 6, bytes("2222")));
  assert.equal(res.complete, true);
  assert.equal(new TextDecoder().decode(res.payload), "112222");
});

test("Reassembler: inconsistent total length never completes", () => {
  const r = new Reassembler();
  const mk = (i, data) => ({ type: TYPE.TEXT, msgId: 5, chunkIdx: i, chunkCount: 2, totalLen: 5, name: "A", data });
  r.add(mk(0, bytes("abc")));
  const res = r.add(mk(1, bytes("d")));
  assert.equal(res.complete, false);
  assert.equal(res.invalid, true);
  assert.equal(res.ackNext, 0);
  assert.equal(r.progress(5), null);
});

test("OutgoingJob: happy path across chunks with named frames", () => {
  const payload = new Uint8Array(17000).map((_, i) => (i * 7) & 0xff);
  const job = new OutgoingJob({ msgId: 123, type: TYPE.PHOTO, payload, name: "WREN-27", tierIndex: 2 });
  const reassembler = new Reassembler();
  let action = job.currentAction();
  let steps = 0;
  while (action.kind === "send") {
    assert.equal(action.capacity, action.symbols * TIERS[2].pps);
    assert.equal(action.ctLen, action.capacity - WIRE_OVERHEAD);
    assert.ok(action.ctLen >= INNER_HEADER_LEN + 1 + "WREN-27".length + action.length);
    const data = payload.subarray(action.offset, action.offset + action.length);
    const inner = buildDataFrame({ type: TYPE.PHOTO, msgId: 123, chunkIdx: action.chunkIdx, chunkCount: action.chunkCount, totalLen: payload.length, name: "WREN-27", data }, action.ctLen);
    const frame = parseInner(inner);
    assert.equal(frame.chunkIdx, action.chunkIdx);
    assert.equal(frame.name, "WREN-27");
    const res = reassembler.add(frame);
    if (res.complete) assert.deepEqual([...res.payload], [...payload]);
    action = job.onAck(res.ackNext);
    steps++;
  }
  assert.equal(action.kind, "done");
  assert.equal(steps, job.plan.count);
  assert.equal(job.retries, 0);
});

test("OutgoingJob: short text completes on a single 4-symbol frame", () => {
  const payload = bytes("Hello from Humgram!");
  const job = new OutgoingJob({ msgId: 1, type: TYPE.TEXT, payload, name: "KITE-31", tierIndex: 2 });
  const action = job.currentAction();
  assert.equal(action.kind, "send");
  assert.equal(action.chunkCount, 1);
  assert.equal(action.mode, (1 << 5) | 12);
  assert.equal(job.onAck(1).kind, "done");
  assert.equal(job.retries, 0);
});

test("OutgoingJob: duplicate completion receipt finishes immediately", () => {
  const job = new OutgoingJob({ msgId: 2, type: TYPE.TEXT, payload: new Uint8Array(9000), name: "KITE-31", tierIndex: 2 });
  job.onAck(1);
  assert.equal(job.onAck(job.plan.count).kind, "done");
});

test("OutgoingJob: timeout retries, then degrades tier and restarts from chunk 0", () => {
  const payload = new Uint8Array(24000).map((_, i) => i & 0xff);
  const job = new OutgoingJob({ msgId: 3, type: TYPE.PHOTO, payload, name: "WREN-27", tierIndex: 2 });
  assert.equal(job.plan.count, 2); // Fast: 256-symbol frame + 64-symbol tail
  assert.equal(job.onAck(1).chunkIdx, 1);
  // first timeout: same tier, same chunk, attempts 2
  let action = job.onTimeout();
  assert.equal(action.kind, "send");
  assert.equal(action.degraded, undefined);
  assert.equal(job.tier, 2);
  assert.equal(action.chunkIdx, 1);
  // second timeout: degrade to Standard and restart at chunk 0 of the new plan
  action = job.onTimeout();
  assert.equal(action.degraded, true);
  assert.equal(job.tier, 1);
  assert.equal(action.chunkIdx, 0);
  assert.equal(action.chunkCount, 2); // Standard fits 24 KB in two frames too (256 + 128 symbols)
  assert.ok(job.retries > 0);
  // a receipt that says "no start yet" while we are on chunk 0: hold on, the timeout decides
  assert.deepEqual(job.onAck(0), { kind: "wait" });
  // deliver chunk 0, then the receiver reports it lost the start: restart at chunk 0 on the same tier
  assert.equal(job.onAck(1).chunkIdx, 1);
  action = job.onAck(0);
  assert.equal(action.kind, "send");
  assert.equal(action.chunkIdx, 0);
  assert.equal(job.tier, 1);
  // finish cleanly
  assert.equal(job.onAck(1).chunkIdx, 1);
  assert.equal(job.onAck(2).kind, "done");
});

test("OutgoingJob: fails only after retries are exhausted at the Safe tier", () => {
  const job = new OutgoingJob({ msgId: 4, type: TYPE.TEXT, payload: bytes("x"), name: "", tierIndex: 0 });
  let action = job.currentAction();
  let timeouts = 0;
  while (action.kind !== "failed" && timeouts < 20) {
    action = job.onTimeout();
    timeouts++;
  }
  assert.equal(action.kind, "failed");
  assert.equal(timeouts, 4);
  assert.equal(job.state, "failed");
});

test("LinkTier: starts Fast, climbs two tiers, cools down after a step-down", () => {
  const link = new LinkTier();
  assert.equal(link.tier, 2);
  assert.deepEqual(link.onDelivered(true), { promoted: false, tier: 2 });
  assert.deepEqual(link.onDelivered(true), { promoted: true, tier: 3 });
  assert.deepEqual(link.onDelivered(true), { promoted: false, tier: 3 });
  assert.deepEqual(link.onDelivered(true), { promoted: true, tier: 4 });
  link.onDelivered(true);
  assert.equal(link.onDelivered(true).promoted, false); // already at the top
  assert.equal(link.tier, 4);

  link.onDegraded(2); // noisy: back to Fast, cooldown 4
  assert.equal(link.tier, 2);
  assert.equal(link.cooldown, 4);
  assert.equal(link.streak, 0);
  // the next 4 clean deliveries only burn the cooldown, no streak
  for (let i = 0; i < 4; i++) {
    assert.equal(link.onDelivered(true).promoted, false);
    assert.equal(link.streak, 0);
  }
  assert.equal(link.cooldown, 0);
  assert.equal(link.onDelivered(true).promoted, false);
  assert.equal(link.onDelivered(true).promoted, true);
  assert.equal(link.tier, 3);

  // unclean delivery resets the streak but keeps the cooldown
  link.onDegraded(1);
  assert.equal(link.cooldown, 4);
  link.onDelivered(false);
  assert.equal(link.cooldown, 4);
  link.onDelivered(true);
  assert.equal(link.cooldown, 3);
  link.onFailed();
  assert.equal(link.streak, 0);

  const top = new LinkTier(TIERS.length - 1, 5, 0);
  assert.equal(top.onDelivered(true).promoted, false);
  assert.equal(top.tier, TIERS.length - 1);
  const bottom = new LinkTier(-3, -1, -1);
  assert.equal(bottom.tier, 0);
  assert.equal(bottom.streak, 0);
  assert.equal(bottom.cooldown, 0);
});

test("audio format helpers and duration/seconds formatting", () => {
  assert.equal(audioFormatForMime("audio/webm;codecs=opus"), 1);
  assert.equal(audioFormatForMime("audio/mp4"), 2);
  assert.equal(audioFormatForMime("audio/mp4;codecs=mp4a.40.2"), 2);
  assert.equal(audioFormatForMime("audio/ogg;codecs=opus"), 3);
  assert.equal(audioFormatForMime("audio/wav"), 4);
  assert.equal(audioFormatForMime("something/else"), 1);
  assert.equal(AUDIO_FORMATS[2], "audio/mp4");
  assert.equal(formatVoiceDuration(7.4), "0:07");
  assert.equal(formatVoiceDuration(65), "1:05");
  assert.equal(formatSeconds(37.4), "37 s");
  assert.equal(formatSeconds(75), "1 min 15 s");
});
