// Frame encryption for Humgram: passphrase -> PBKDF2-HMAC-SHA256 (600k iterations) -> AES-256-GCM.
// Uses WebCrypto only (browser secure contexts and Node 20+). Every frame gets a fresh random 96-bit IV;
// the AAD binds a ciphertext to its modem frame capacity so a frame cannot be re-sliced into another mode.

export const KDF_ITERATIONS = 600000; // OWASP 2023+ recommendation for PBKDF2-HMAC-SHA256
export const KDF_SALT = "humgram/v2 passphrase";
export const IV_LEN = 12;
export const TAG_LEN = 16;
export const MIN_PASSPHRASE = 8;

const encoder = new TextEncoder();
const subtle = globalThis.crypto.subtle;
const cache = new Map(); // passphrase -> Promise<CryptoKey> (only for the default iteration count)

export function deriveKey(passphrase, { iterations = KDF_ITERATIONS } = {}) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE) {
    return Promise.reject(new Error(`passphrase needs at least ${MIN_PASSPHRASE} characters`));
  }
  const useCache = iterations === KDF_ITERATIONS;
  const cacheKey = `${iterations}\u0000${passphrase}`;
  if (useCache && cache.has(cacheKey)) return cache.get(cacheKey);
  const promise = (async () => {
    const base = await subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "PBKDF2", salt: encoder.encode(KDF_SALT), iterations, hash: "SHA-256" },
      base,
      { name: "AES-GCM", length: 256 },
      false, // non-extractable
      ["encrypt", "decrypt"],
    );
  })();
  if (useCache) {
    cache.set(cacheKey, promise);
    promise.catch(() => cache.delete(cacheKey));
  }
  return promise;
}

export function forgetKeys() { cache.clear(); }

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
