# Security model & disclosure

## In plain words

- Your **passphrase** is turned into a secret key, and every sound-frame Humgram sends is locked with that key
  (AES-256-GCM). Without the passphrase, nobody can read a message, change one, or fake a "Delivered" receipt.
- Your name, the kind of message (text, photo, voice note), the sizes and the ids are locked too. Every device
  uses the same fixed modem call sign, so the sound does not reveal who is speaking.
- What an eavesdropper can still tell: **that** a hum happened, **when**, and roughly **how big** it was.
- What breaks it: a **weak passphrase** (someone can guess it offline from a recording — use 4+ random words), a
  compromised phone or browser, or someone you gave the passphrase to.
- This is not an anonymity tool and not a replacement for Signal. There is no forward secrecy: changing the
  passphrase later does not protect old recordings if the old one was weak.
- Jamming (blocking the sound with noise) is out of scope — Humgram is meant for quiet rooms.

The sections below give the exact technical detail.

## Reporting a vulnerability

Please open a private [GitHub security advisory](../../security/advisories/new) for this repository (or a minimal
private issue if advisories are unavailable). Include the affected version/commit, a reproduction (a recorded WAV
is great) and what an attacker gains. Please do not publish a working attack before a fix is released.

## What Humgram protects

Humgram assumes the room is hostile: anyone can listen, record, or transmit. Sound is the wire, so the only
secret is the **passphrase** both devices type.

**Key derivation.** `PBKDF2-HMAC-SHA256(passphrase, salt="humgram/v2 passphrase", 600,000 iterations)` → 256-bit
key for **AES-256-GCM** via WebCrypto. 600,000 is OWASP's current recommendation for PBKDF2-HMAC-SHA256. The key is
non-extractable and exists only in memory. Passphrases shorter than 8 characters are refused.

**Wire frame.** Every modem payload (capacity = symbols × payload bytes/symbol) is exactly
`iv(12) ‖ ciphertext ‖ tag(16)`. The plaintext length is always `capacity − 28`, so ciphertext length tells nothing
beyond the already-visible modem mode. Each frame gets a fresh random 96-bit IV from `crypto.getRandomValues`; the
AAD is `"humgram/v2:" + capacity`, binding a ciphertext to its modem frame size (it cannot be re-sliced into another
mode). Any bit flip, truncation or re-use in a different capacity fails authentication and the frame is dropped.

**Inner frame (encrypted).** 18-byte header (`HG`, version 2, type, message id, chunk index/count, chunk length,
total length, name length) + sender name (≤ 9 bytes) + chunk bytes + zero padding. Message type (text / photo /
voice / receipt), sizes, ids and sender names are all inside the ciphertext.

**Fixed preamble.** ROBUSTO's preamble carries a call sign in the clear. Humgram always uses the constant
`HUMGRAM`, so the waveform does not expose personal names; the display name lives in the encrypted inner frame.

**Receipts.** A receipt is a sealed frame too (4-symbol mode, 48-byte capacity): header + next-expected chunk index,
AES-256-GCM under the same key. Without the passphrase nobody can forge or replay a receipt for a message they
did not open.

**Fail closed.** A frame that does not authenticate produces no UI output; the receiver shows a throttled hint that
a heard message would not open (the usual cause is a mismatched passphrase).

**On-device storage.** Chat history (including photos and voice notes as data URLs) is stored in `localStorage` in
plaintext on the device, so the owner can scroll back. The passphrase is kept in `sessionStorage` for the tab only
and never written to disk. At-rest encryption of history is out of scope; use a locked device.

## What it does not hide (metadata & limits)

- **Traffic analysis.** A nearby observer can tell *that* a transmission happened, when, how many frames it used
  and each frame's modem mode, hence roughly how big the message is and whether it is a short text, a photo or a
  multi-frame voice note. The full envelope is hidden; the envelope size is not.
- **Jamming / denial of service.** Loud noise, ultrasound or a second transmitter can block receipts or data. Out
  of scope by design (quiet-room use).
- **Offline guessing.** A recorded handshake-free system can be attacked offline: an attacker who records frames can
  test passphrase guesses at 600k PBKDF2-SHA256 per guess. Pick a passphrase with ~50+ bits of entropy (4+ random
  words); a weak passphrase is guessable no matter how strong AES is.
- **No forward secrecy.** The key depends only on the passphrase. If the passphrase leaks later, recordings made
  earlier can be decrypted. Fix: change the passphrase (and don't reuse the old one).
- **Anyone with the passphrase is a peer.** They can read, send and acknowledge as any call sign. The passphrase is
  the only identity.
- **Endpoint compromise.** Malware, a hostile browser extension or an unlocked phone can read the history, the
  live session, or the microphone. Encryption in the page cannot prevent that.
- **The page itself.** Phones need HTTPS. `tools/serve_https.mjs` uses a self-signed certificate for LAN dev; a
  LAN attacker could attempt to intercept the initial page load. For real threat models host the static folder on
  a trusted HTTPS origin (or install the dev certificate as trusted) so users never click through a warning.
- **The modem air interface is public and frozen.** Its sync/preamble, modulation and CRC are not secret; the
  ciphertext inside is. Modem metadata (fixed call sign, mode, frame timing) is visible.
- **Receipt semantics.** A receipt proves someone holding the passphrase decrypted the message. It does not prove
  which device or person.

## Cryptography references

- OWASP Password Storage Cheat Sheet — PBKDF2-HMAC-SHA256 work factor 600,000:
  <https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html>
- MDN `AesGcmParams` — IV must be unique per key, 96 bits recommended, IV is not secret:
  <https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams>
- NIST SP 800-38D — GCM recommended 96-bit IVs and 128-bit tags.
- W3C Web Cryptography API — `deriveKey` / `encrypt` / `decrypt`:
  <https://www.w3.org/TR/WebCryptoAPI/>

See [docs/RESEARCH.md](docs/RESEARCH.md) for the full reading list and [docs/PROTOCOL.md](docs/PROTOCOL.md) for the
exact byte layouts.
