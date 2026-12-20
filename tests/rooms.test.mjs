import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ROOM_WORDS, WORDLIST_SIZE, WORDLIST, generateRoomCode, normalizeRoomCode,
} from "../js/rooms.js";

const CANONICAL = "abandon ability able about above absent";

test("wordlist is the 2048-word BIP-39 English list, verbatim", () => {
  assert.equal(WORDLIST_SIZE, 2048);
  assert.equal(ROOM_WORDS, 6);
  assert.equal(WORDLIST.length, 2048);
  for (const w of WORDLIST) assert.match(w, /^[a-z]+$/);
  assert.equal(new Set(WORDLIST).size, 2048, "no duplicate words");
  assert.deepEqual([...WORDLIST].sort(), [...WORDLIST], "sorted");
  assert.equal(WORDLIST[0], "abandon");
  assert.equal(WORDLIST[2047], "zoo");
  // same bytes as upstream bitcoin/bips bip-0039/english.txt
  const hash = createHash("sha256").update(WORDLIST.join("\n") + "\n").digest("hex");
  assert.equal(hash, "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda");
});

test("generateRoomCode returns six valid words joined by single spaces", () => {
  const known = new Set(WORDLIST);
  const codes = new Set();
  for (let i = 0; i < 20; i++) {
    const code = generateRoomCode();
    const tokens = code.split(" ");
    assert.equal(tokens.length, 6);
    for (const t of tokens) assert.ok(known.has(t), `unexpected word ${t}`);
    assert.deepEqual(normalizeRoomCode(code), { ok: true, code }, "generated code is already canonical");
    codes.add(code);
  }
  assert.ok(codes.size > 1, "codes vary between calls");
});

test("generateRoomCode maps injected uint16 values without bias", () => {
  let asked = 0;
  const zeros = (count) => { asked = count; return new Uint16Array(count); };
  assert.equal(generateRoomCode(zeros), "abandon abandon abandon abandon abandon abandon");
  assert.equal(asked, 6, "asks for six uint16 values");

  const sequential = (count) => Uint16Array.from({ length: count }, (_, i) => i);
  assert.equal(generateRoomCode(sequential), "abandon ability able about above absent");
  assert.equal(generateRoomCode(sequential), `${WORDLIST[0]} ${WORDLIST[1]} ${WORDLIST[2]} ${WORDLIST[3]} ${WORDLIST[4]} ${WORDLIST[5]}`);

  // 65536 = 2048 × 32: values wrap modulo 2048 with no rejection step.
  const wrap = Uint16Array.from([0, 2047, 2048, 2049, 4096, 65535]);
  assert.equal(generateRoomCode((count) => { assert.equal(count, 6); return wrap; }),
    `${WORDLIST[0]} ${WORDLIST[2047]} ${WORDLIST[0]} ${WORDLIST[1]} ${WORDLIST[0]} ${WORDLIST[2047]}`);
  assert.equal(generateRoomCode(() => wrap), "abandon zoo abandon ability abandon zoo");
  assert.throws(() => generateRoomCode(() => new Uint16Array(5)));
});

test("normalizeRoomCode accepts case, whitespace and separator variants", () => {
  for (const sep of [" ", "   ", "\t", "\n", "\r\n", " \t\n ", "-", " - ", "--", "–", "—", " - – — ", "_", ",", " , ", ","]) {
    const input = `  Abandon${sep}ABILITY${sep}Able${sep}About${sep}Above${sep}Absent  `;
    assert.deepEqual(normalizeRoomCode(input), { ok: true, code: CANONICAL }, `separator ${JSON.stringify(sep)}`);
  }
  assert.deepEqual(normalizeRoomCode("ABANDON-ability—Able_About,Above\tAbsent"), { ok: true, code: CANONICAL });
  assert.deepEqual(normalizeRoomCode(CANONICAL), { ok: true, code: CANONICAL });
  // leading/trailing whitespace and separators are dropped
  assert.deepEqual(normalizeRoomCode(" , abandon ability able about above absent — "), { ok: true, code: CANONICAL });
  // canonical output is stable and idempotent
  const once = normalizeRoomCode("  Abandon, Ability, Able About Above Absent ");
  assert.deepEqual(once, { ok: true, code: CANONICAL });
  assert.deepEqual(normalizeRoomCode(once.code), once);
});

test("normalizeRoomCode rejects anything but exactly six tokens with count", () => {
  const cases = [
    "", "   ", "\n\t", "abandon", "abandon ability able about above",
    "abandon ability able about above absent ability",
  ];
  for (const input of cases) {
    assert.deepEqual(normalizeRoomCode(input), { ok: false, error: "count" }, JSON.stringify(input));
  }
  // count is checked before words: a short code with a bogus word still reports count
  assert.deepEqual(normalizeRoomCode("nope ability able about above"), { ok: false, error: "count" });
  // non-strings
  for (const input of [null, undefined, 0, 42, {}, ["abandon"]]) {
    assert.deepEqual(normalizeRoomCode(input), { ok: false, error: "count" });
  }
});

test("normalizeRoomCode rejects unknown words by 1-based position, with no prefix or fuzzy matching", () => {
  assert.deepEqual(normalizeRoomCode("notaword ability able about above absent"), { ok: false, error: "word", index: 1 });
  assert.deepEqual(normalizeRoomCode("abandon ability zzz about above absent"), { ok: false, error: "word", index: 3 });
  assert.deepEqual(normalizeRoomCode("abandon ability able about nope absent"), { ok: false, error: "word", index: 5 });
  assert.deepEqual(normalizeRoomCode("abandon ability able about above nope"), { ok: false, error: "word", index: 6 });
  // prefixes and near-words are not accepted
  assert.deepEqual(normalizeRoomCode("aban ability able about above absent"), { ok: false, error: "word", index: 1 });
  assert.deepEqual(normalizeRoomCode("abandon ability able about above aban"), { ok: false, error: "word", index: 6 });
  assert.deepEqual(normalizeRoomCode("abandoned ability able about above absent"), { ok: false, error: "word", index: 1 });
  assert.deepEqual(normalizeRoomCode("abandon ability able about above absentt"), { ok: false, error: "word", index: 6 });
  // Cyrillic "а" is not the Latin "a"
  assert.deepEqual(normalizeRoomCode("\u0430bandon ability able about above absent"), { ok: false, error: "word", index: 1 });
  // first bad token wins
  assert.deepEqual(normalizeRoomCode("x ability able about above y"), { ok: false, error: "word", index: 1 });
});

test("normalizeRoomCode rejects tokens with non-ASCII characters before lowercasing", () => {
  // U+212A KELVIN SIGN lowercases to "k": "Kite" must not fold into the list word "kite".
  assert.deepEqual(normalizeRoomCode("abandon ability able about above \u212Aite"), { ok: false, error: "word", index: 6 });
  assert.deepEqual(normalizeRoomCode("\u212Aite ability able about above absent"), { ok: false, error: "word", index: 1 });
  // accented Latin and Cyrillic look-alikes are rejected too
  assert.deepEqual(normalizeRoomCode("abandon ability able about above \u00E9lite"), { ok: false, error: "word", index: 6 });
  assert.deepEqual(normalizeRoomCode("abandon ability able about ab\u00F3ve absent"), { ok: false, error: "word", index: 5 });
  assert.deepEqual(normalizeRoomCode("abandon ability able about above \u0430bsent"), { ok: false, error: "word", index: 6 });
  // first offending token is reported
  assert.deepEqual(normalizeRoomCode("abandon \u212Aite able about above \u00E9lite"), { ok: false, error: "word", index: 2 });
});
