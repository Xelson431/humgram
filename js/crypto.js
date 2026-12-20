// Key derivation for Humgram: passphrase or room code -> PBKDF2-HMAC-SHA256 (600k iterations, 64 bytes).
//   bytes[0..31]  -> AES-256-GCM key (non-extractable)
//   bytes[32..63] -> badge  = hex(SHA-256("humgram/v2 room badge" || tail))[0..3]  (4 hex chars, shown uppercase)
//                    roomId = hex(SHA-256("humgram/v2 room id" || tail))[0..15]   (16 hex chars, storage only)
// The raw 64 bytes never leave this module. Room codes are passphrases: never log them, put them in a URL,
// or write them to storage. Every frame gets a fresh random 96-bit IV; the AAD binds a ciphertext to its
// modem frame capacity so a frame cannot be re-sliced into another mode.

export const KDF_ITERATIONS = 600000; // OWASP 2023+ recommendation for PBKDF2-HMAC-SHA256
export const KDF_SALT = "humgram/v2 passphrase";
export const IV_LEN = 12;
export const TAG_LEN = 16;
export const MIN_PASSPHRASE = 8;

const encoder = new TextEncoder();
const subtle = globalThis.crypto.subtle;
const BADGE_PREFIX = encoder.encode("humgram/v2 room badge");
const ROOM_ID_PREFIX = encoder.encode("humgram/v2 room id");
const CACHE_KEY_PREFIX = encoder.encode("humgram/v2 cache key");
// Keyed by hex(SHA-256("humgram/v2 cache key" || UTF-8(code))), never by the code itself, so the cache
// does not retain the plaintext room code. Only for the default iteration count.
const cache = new Map(); // digest -> Promise<{ key, badge, roomId }>
// In-flight default derivations so concurrent calls for the same code share one promise. Entries are
// dropped as soon as the derivation settles; the result then lives only under its digest in `cache`.
const pending = new Map(); // code -> Promise (transient)
let cacheEpoch = 0;

// First `chars` hex chars (even count) of a digest.
function hex(bytes, chars) {
  let out = "";
  for (let i = 0; i < chars / 2; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

// hex(SHA-256(prefix || tail))[0..chars-1]; the concatenated input is zeroed after use.
async function domainHex(prefix, tail, chars) {
  const input = new Uint8Array(prefix.length + tail.length);
  input.set(prefix);
  input.set(tail, prefix.length);
  try {
    return hex(new Uint8Array(await subtle.digest("SHA-256", input)), chars);
  } finally {
    input.fill(0);
  }
}

// One PBKDF2 call, split into the AES key and the hidden tail the badge/roomId are derived from.
async function deriveMaterial(code, iterations) {
  const base = await subtle.importKey("raw", encoder.encode(code), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await subtle.deriveBits(
    { name: "PBKDF2", salt: encoder.encode(KDF_SALT), iterations, hash: "SHA-256" }, base, 512));
  const tail = bits.slice(32);
  try {
    const key = await subtle.importKey("raw", bits.subarray(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
    const [badge, roomId] = await Promise.all([
      domainHex(BADGE_PREFIX, tail, 4),
      domainHex(ROOM_ID_PREFIX, tail, 16),
    ]);
    return { key, badge, roomId };
  } finally {
    bits.fill(0);
    tail.fill(0);
  }
}

// Cache id for a code: full 64-hex SHA-256 over a domain-separated prefix and the UTF-8 code.
async function cacheKey(code) {
  const bytes = encoder.encode(code);
  try {
    return await domainHex(CACHE_KEY_PREFIX, bytes, 64);
  } finally {
    bytes.fill(0);
  }
}

async function deriveCached(code) {
  const epoch = cacheEpoch;
  const id = await cacheKey(code);
  const hit = cache.get(id);
  if (hit) return hit;
  const promise = deriveMaterial(code, KDF_ITERATIONS);
  if (epoch === cacheEpoch) {
    cache.set(id, promise);
    promise.catch(() => { if (cache.get(id) === promise) cache.delete(id); });
  }
  return promise;
}

// Any string (a canonical room code, or a passphrase) -> { key, badge, roomId }. No length rule here:
// room-code validation lives in rooms.js. Default-iteration results are cached until forgetKeys(), keyed by
// a digest of the code so the cache never retains the plaintext room code.
export function deriveRoomKey(code, { iterations = KDF_ITERATIONS } = {}) {
  if (typeof code !== "string") return Promise.reject(new TypeError("code must be a string"));
  if (iterations !== KDF_ITERATIONS) return deriveMaterial(code, iterations);
  const inFlight = pending.get(code);
  if (inFlight) return inFlight;
  const promise = deriveCached(code);
  pending.set(code, promise);
  const settle = () => { if (pending.get(code) === promise) pending.delete(code); };
  promise.then(settle, settle);
  return promise;
}

// Legacy passphrase entry point: same KDF, returns only the AES key (bytes[0..31], same as before).
export function deriveKey(passphrase, { iterations = KDF_ITERATIONS } = {}) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE) {
    return Promise.reject(new Error(`passphrase needs at least ${MIN_PASSPHRASE} characters`));
  }
  return deriveRoomKey(passphrase, { iterations }).then(({ key }) => key);
}

export function forgetKeys() {
  cacheEpoch++;
  cache.clear();
  pending.clear();
}

function aadFor(capacity) {
  return encoder.encode(`humgram/v2:${capacity}`);
}

// Seals a plaintext whose length is exactly capacity - IV_LEN - TAG_LEN; returns capacity wire bytes.
export async function seal(key, plaintext, capacity) {
  if (plaintext.length + IV_LEN + TAG_LEN !== capacity) {
    throw new Error(`plaintext of ${plaintext.length} B does not fit a ${capacity} B frame`);
  }
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_LEN));
  const sealed = new Uint8Array(await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aadFor(capacity), tagLength: 128 }, key, plaintext));
  const wire = new Uint8Array(capacity);
  wire.set(iv, 0);
  wire.set(sealed, IV_LEN);
  return wire;
}

// Opens wire bytes of the given capacity; returns the plaintext or null if it does not authenticate.
export async function open(key, wire, capacity = wire.length) {
  if (!wire || wire.length !== capacity || capacity < IV_LEN + TAG_LEN) return null;
  try {
    const plain = await subtle.decrypt(
      { name: "AES-GCM", iv: wire.subarray(0, IV_LEN), additionalData: aadFor(capacity), tagLength: 128 },
      key,
      wire.subarray(IV_LEN),
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}
