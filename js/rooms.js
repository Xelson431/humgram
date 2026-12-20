// Room codes for Humgram: six words from the BIP-39 English list, lowercase, single spaces (~66 bits).
// A room code is a passphrase: never log it, put it in a URL, or write it to storage.
import { WORDLIST } from "./wordlist-bip39.js";

export { WORDLIST };
export const WORDLIST_SIZE = 2048;
export const ROOM_WORDS = 6;

const WORD_SET = new Set(WORDLIST);
const ASCII_TOKEN = /^[A-Za-z]+$/;
const SEPARATORS = /[\s\-–—_,]+/; // whitespace, hyphen, en dash, em dash, underscore, comma
const randomUint16s = (count) => globalThis.crypto.getRandomValues(new Uint16Array(count));

// `rng(count)` returns `count` uint16 values (default: crypto.getRandomValues).
// 65536 = 2048 × 32, so `v % 2048` is exactly uniform — no rejection sampling needed.
export function generateRoomCode(rng = randomUint16s) {
  const values = rng(ROOM_WORDS);
  if (values?.length !== ROOM_WORDS) throw new Error(`rng must return ${ROOM_WORDS} uint16 values`);
  return Array.from(values, (v) => WORDLIST[v % WORDLIST_SIZE]).join(" ");
}

// Canonical form: lowercase list words joined by single spaces; only this string feeds the KDF.
// Returns { ok: true, code }, { ok: false, error: "count" } or { ok: false, error: "word", index } (1-based).
// No fuzzy or prefix matching: every token must be a full list word.
export function normalizeRoomCode(input) {
  if (typeof input !== "string") return { ok: false, error: "count" };
  const rawTokens = input.split(SEPARATORS).filter(Boolean);
  if (rawTokens.length !== ROOM_WORDS) return { ok: false, error: "count" };
  const tokens = [];
  for (let i = 0; i < rawTokens.length; i++) {
    // ASCII-only before lowercasing: Unicode folding maps e.g. U+212A KELVIN SIGN to "k".
    if (!ASCII_TOKEN.test(rawTokens[i])) return { ok: false, error: "word", index: i + 1 };
    const token = rawTokens[i].toLowerCase();
    if (!WORD_SET.has(token)) return { ok: false, error: "word", index: i + 1 };
    tokens.push(token);
  }
  return { ok: true, code: tokens.join(" ") };
}
