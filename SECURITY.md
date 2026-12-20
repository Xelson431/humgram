# Security model & disclosure

## In plain words

- Your **room code** (six random words) is turned into a secret key, and every sound-frame Humgram sends is locked
  with that key (AES-256-GCM). Without the room code, nobody can read a message, change one, or fake a "Delivered"
  receipt.
- Every room code is generated on the phone from a 2,048-word list: six words, 11 bits each, **66 bits** of
  randomness. That is far beyond guessing from a recording. The app never stores the code, never puts it in a link,
  and drops it from memory once the key is derived.
- Your name, the kind of message (text, photo, voice note), the sizes and the ids are locked too. Every device
  uses the same fixed modem call sign, so the sound does not reveal who is speaking.
- Both phones in a room show the same four-character **room badge** (e.g. `Room 7F3A`) so you can compare them by
  eye. The badge is a fingerprint for people, not a secret: it never decides who can read anything.
- What an eavesdropper can still tell: **that** a hum happened, **when**, and roughly **how big** it was.
- What breaks it: someone you shared the room code with (or who saw it on your screen or clipboard while it was
  shown), a compromised phone or browser, or an unlocked device with your saved history on it.
- This is not an anonymity tool and not a replacement for Signal. There is no forward secrecy: changing rooms
  later does not protect old recordings if the old room code leaks.
- Jamming (blocking the sound with noise) is out of scope — Humgram is meant for quiet rooms.

The sections below give the exact technical detail.

## Reporting a vulnerability

Please open a private [GitHub security advisory](../../security/advisories/new) for this repository (or a minimal
private issue if advisories are unavailable). Include the affected version/commit, a reproduction (a recorded WAV
is great) and what an attacker gains. Please do not publish a working attack before a fix is released.

## What Humgram protects

Humgram assumes the room is hostile: anyone can listen, record, or transmit. Sound is the wire, so the only
secret is the **room code** both phones share.

**Room codes.** A room code is six words from the embedded BIP-39 English list (2,048 words, MIT;
`js/wordlist-bip39.js`, verbatim upstream data checked by SHA-256 in `tests/rooms.test.mjs`), lowercase, joined
by single spaces. `generateRoomCode` (`js/rooms.js`) draws six `uint16` values from `crypto.getRandomValues`;
because 65,536 = 2,048 × 32, `value % 2048` is exactly uniform — no bias and no rejection step. Six words = 6 × 11
= **66 bits** of entropy. The code never appears in a URL, link, page title, log line, error message, toast, data
attribute or storage entry; Share sends the bare text with no URL. On Create the code is generated once per gate
entry and dropped from memory and the page once the key is derived or a gate attempt fails.

**Room-code input.** `normalizeRoomCode` (`js/rooms.js`) splits on runs of whitespace, `-`, en dash, em dash, `_`
or `,`, requires exactly six tokens, and requires each token to match `^[A-Za-z]+$` *before* lowercasing and to
equal a list word exactly. There is no fuzzy, prefix or look-alike matching and no Unicode case folding: a Kelvin
sign (which lowercases to "k") or a Cyrillic "а" is rejected, not folded onto a Latin word. Errors are "Enter all
6 words." or "Word N isn't a room word." (1-based) and never "room not found" — any valid code opens a room
offline. Only the canonical code (lowercase list words, single spaces) is passed to the KDF.

**Key derivation.** One PBKDF2-HMAC-SHA256 call over the canonical room code — salt `"humgram/v2 passphrase"`,
600,000 iterations (OWASP's current recommendation for PBKDF2-HMAC-SHA256), `deriveBits(512)` → 64 bytes — is
split:

- `bytes[0..31]` → imported raw as the **AES-256-GCM key**, non-extractable. The 64-byte buffer is zeroed right
  after the import.
- `tail = bytes[32..63]` → never exposed raw. `badge = hex(SHA-256("humgram/v2 room badge" ‖ tail))[0..3]` (4
  lowercase hex chars, shown uppercase) and `roomId = hex(SHA-256("humgram/v2 room id" ‖ tail))[0..15]` (16
  lowercase hex chars, storage only). The concatenated hash input and the tail are zeroed after use.
- Default-iteration derivations are cached in memory under `hex(SHA-256("humgram/v2 cache key" ‖ UTF-8(code)))`
  (the full 64-hex digest, never the code), so the cache does not retain the plaintext room code.
  `forgetKeys()` clears the cache and in-flight derivations; it is called on Change room and on a failed gate
  attempt. A short-lived in-flight map avoids duplicate concurrent PBKDF2 calls for the same code and is cleared
  as soon as the derivation settles.
- Legacy parity: `deriveKey(passphrase)` returns only the key from `bytes[0..31]` of the same KDF, so keys derived
  from 0.1.0 passphrases are unchanged (tested). The 8-character minimum rule stays on `deriveKey`; room-code
  validation lives in `js/rooms.js`.

**Wire frame.** Every modem payload (capacity = symbols × payload bytes/symbol) is exactly
`iv(12) ‖ ciphertext ‖ tag(16)`. The plaintext length is always `capacity − 28`, so ciphertext length tells nothing
beyond the already-visible modem mode. Each frame gets a fresh random 96-bit IV from `crypto.getRandomValues`; the
AAD is `"humgram/v2:" + capacity`, binding a ciphertext to its modem frame size (it cannot be re-sliced into another
mode). Any bit flip, truncation or re-use in a different capacity fails authentication and the frame is dropped.

**Inner frame (encrypted).** 18-byte header (`HG`, version 2, type, message id, chunk index/count, chunk length,
total length, name length) + sender name (0–24 UTF-8 bytes) + chunk bytes + zero padding. Message type (text /
photo / voice / receipt), sizes, ids and sender names are all inside the ciphertext.

**Sender names.** The optional "Your name" field is trimmed, stripped of Unicode Cc/Cf control and format
characters (`cleanDisplayName`) and capped at **24 UTF-8 bytes**. The same cleanup runs again on received names
before display, and names are rendered as text, never HTML. A blank name is sent as `Guest`, and a received empty name is also shown as
"Guest". Every length check counts UTF-8 bytes, not JavaScript UTF-16 code units. The cap was 9 bytes in 0.1.0;
the inner version stays 2 and names of 9 bytes or fewer interoperate in both directions. 0.1.0 builds silently
drop frames whose name length is over 9, so a 10–24-byte name requires both phones on 0.2.0 (the app adds a
reload hint after two failed sends).

**Fixed preamble.** ROBUSTO's preamble carries a call sign in the clear. Humgram always uses the constant
`HUMGRAM`, so the waveform does not expose personal names; the display name lives in the encrypted inner frame.

**Receipts.** A receipt is a sealed frame too (4-symbol mode, 48-byte capacity): header + next-expected chunk index,
AES-256-GCM under the same key. Without the room code nobody can forge or replay a receipt for a message they did
not open.

**Fail closed.** A frame that does not authenticate produces no message and no plaintext UI output. The receiver
does record that it *heard* something it could not open, and shows a throttled, non-modal banner: "Heard the
other phone, can't open its messages — different rooms?" with this phone's badge, `Room ····` for the unreadable
peer, and Change room. The banner never says "wrong key", "decryption failed" or "room not found", never shows a
peer badge, and never blocks sending or receiving. It stays until a valid frame opens and re-shows at most once
per 8 seconds after a valid frame cleared it. A frame that opens but fails to parse counts as heard (no banner).

**On-device storage.** Chat history (including photos and voice notes as data URLs) is stored in `localStorage` in
plaintext so the owner can scroll back, kept separately per room under `humgram.v2.rooms`:
`{v: 1, rooms: {[roomId]: {at, messages}}, earlier?}`. Buckets are keyed by the 16-hex `roomId` — never by the
room code — and hold up to 400 messages each; at most 10 room buckets are kept, least recently written evicted
(the current room and `earlier` are never evicted). `humgram.v2.name` holds the display name (trimmed, Cc/Cf
stripped, ≤ 24 UTF-8 bytes; empty = Guest) and `humgram.v2.tier` holds the link ladder state. Legacy keys from
0.1.0 are migrated once on load: `humgram.v2.callSign` is adopted into `name` (only when no name is stored and the
value is valid) and removed; `humgram.v2.history` is moved into `earlier.messages` (validated, never shown, never
merged, never a room bucket) and deleted only after `humgram.v2.rooms` saves. `sessionStorage` is never written,
and any legacy `humgram.v2.passphrase` key is removed on load. In memory the session holds only the
non-extractable key, the 4-hex badge and the 16-hex room id; the room code is dropped after derivation. At-rest
encryption of history is out of scope; use a locked device.

## What it does not hide (metadata & limits)

- **Traffic analysis.** A nearby observer can tell *that* a transmission happened, when, how many frames it used
  and each frame's modem mode, hence roughly how big the message is and whether it is a short text, a photo or a
  multi-frame voice note. The full envelope is hidden; the envelope size is not.
- **Jamming / denial of service.** Loud noise, ultrasound or a second transmitter can block receipts or data. Out
  of scope by design (quiet-room use).
- **Offline guessing.** This is a handshake-free system, so an attacker who records frames can test room-code
  guesses offline, at one full PBKDF2-HMAC-SHA256 evaluation (two 256-bit output blocks, 600,000 iterations each)
  per guess. Generated room codes carry 66 bits — about 2^65 guesses on average — which puts offline guessing out
  of reach. Users no longer choose passphrases: every room code is machine-generated from the 2,048-word list
  (0.1.0's "use 4+ random words" advice no longer applies).
- **Badge and roomId leaks.** The badge and the room id are truncated, domain-separated SHA-256 hashes of the
  *second* half of the PBKDF2 output, never of the AES key bytes (which come from the first half). Knowing a
  room's badge or room id does not make guessing cheaper: confirming a candidate code still costs one full PBKDF2
  evaluation, exactly like testing the candidate against a recorded frame's GCM tag — and the tag test is stronger
  (128-bit authentication) and at least as cheap. The badge shown in the UI is 16 bits and exists only for people
  to compare; it is never used to accept, reject or decrypt anything, so two different room codes showing the same
  badge (about 1 chance in 65,536 per pair) have no security consequence. The room id is 64 bits, never displayed,
  and used only as a storage key; anyone who can read it from `localStorage` already has the plaintext history
  stored beside it.
- **The room code on screen or clipboard.** While the Create tab shows the code, or after Copy puts it on the
  clipboard, anyone who can see the screen or read the clipboard learns the room code and can join the room.
  Humgram does not auto-hide the code; share it the way you would show a key. Change room gives a fresh code.
- **No forward secrecy.** The key depends only on the room code. If the room code leaks later, recordings made
  earlier can be decrypted. Changing rooms gives new messages a new code, but it does not protect old recordings.
- **Anyone with the room code is a peer.** They can read, send and acknowledge as any name. The room code is the
  only identity; names are self-chosen labels.
- **Endpoint compromise.** Malware, a hostile browser extension or an unlocked phone can read the history, the
  live session, or the microphone. Encryption in the page cannot prevent that.
- **The page itself.** Phones need HTTPS. `tools/serve_https.mjs` uses a self-signed certificate for LAN dev; a
  LAN attacker could attempt to intercept the initial page load. For real threat models host the static folder on
  a trusted HTTPS origin (or install the dev certificate as trusted) so users never click through a warning.
- **The modem air interface is public and frozen.** Its sync/preamble, modulation and CRC are not secret; the
  ciphertext inside is. Modem metadata (fixed call sign, mode, frame timing) is visible.
- **Receipt semantics.** A receipt proves someone holding the room code decrypted the message. It does not prove
  which device or person.
- **Version skew with 0.1.0 phones.** An old build drops frames whose sender name is longer than 9 UTF-8 bytes; on
  the air this looks like "no reply". For a 10–24-byte name, run 0.2.0 on both phones.

## Cryptography references

- OWASP Password Storage Cheat Sheet — PBKDF2-HMAC-SHA256 work factor 600,000:
  <https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html>
- BIP-39 English word list — Marek Palatinus, Pavol Rusnak, Aaron Voisine and Sean Bowe, MIT licence;
  upstream <https://github.com/bitcoin/bips/blob/master/bip-0039/english.txt>, local notice
  [js/wordlist-bip39.LICENSE](js/wordlist-bip39.LICENSE).
- MDN `AesGcmParams` — IV must be unique per key, 96 bits recommended, IV is not secret:
  <https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams>
- NIST SP 800-38D — GCM recommended 96-bit IVs and 128-bit tags.
- W3C Web Cryptography API — `deriveBits` / `deriveKey` / `encrypt` / `decrypt`:
  <https://www.w3.org/TR/WebCryptoAPI/>

See [docs/RESEARCH.md](docs/RESEARCH.md) for the full reading list and [docs/PROTOCOL.md](docs/PROTOCOL.md) for the
exact byte layouts.
