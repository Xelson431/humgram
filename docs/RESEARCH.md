# Research notes & sources

Collected 2026-12-19 with web search / page fetch tooling. Claims are marked where they come from vendor READMEs
rather than measurements here.

## 1. Modem choice (measured locally)

Three browser-capable data-over-sound stacks were compared in Node against the same simulated acoustic channel
(`tests/chansim.mjs`: 250–3200 Hz band-pass, room-like multipath taps, ±127 ppm clock offset, AWGN, soft clipping):

| Stack | Text 100 B | Photo-size data | Decode cost (Node) | Notes |
| --- | --- | --- | --- | --- |
| **ROBUSTO** (picked) | 1.1 s frame at every tier | 9 KB on Fast in 19 s incl. receipt; 13 s on Turbo; 10 s on Ludicrous | 10–250 ms per frame (≈ 100× realtime) | prebuilt 44.1/48 kHz wasm, 0BSD, frozen air interface |
| sonance | robust 0.95 s, balanced 0.31 s | stream 1 KB: robust 39.8 s (22 packets, repair=16), balanced 11.7 s | ≈ 0.2–1× realtime in wasm | Rust, MIT; built + `cargo test` clean; heavy CPU for live mic |
| ggwave | 8–16 B/s, 140 B frames (documented) | impractical | fast | great for beeps, not media |

ROBUSTO long-frame sweep (3 trials each, sim channel, payload = capacity − 60 B) — the numbers that chose the ladder:

| ROBUSTO mode | Frame | clean / band-pass | room multipath | room + 20 dB | room + 10 dB | room + 5 dB |
| --- | --- | --- | --- | --- | --- | --- |
| QPSK 8/16 (idx 4) | 64 sym (9.3 s) | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| QAM16 8/16 (idx 10) | 64–128 sym | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| QAM16 10/16 (idx 12) | 64–128 sym | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| QAM64 11/16 (idx 17) | 64–128 sym | 3/3 | 3/3 | 3/3 | 3/3 | 0/3 |
| QAM64 13/16 (idx 19) | 64–128 sym | 3/3 | 3/3 | 3/3 | 0/3 | 0/3 |
| QAM64 14/16 (idx 20) | 64–128 sym | 3/3 | 0/3 | 0/3 | 0/3 | 0/3 |
| QAM256 11/16 (idx 21) | 64–128 sym | 3/3 | 0/3 | 0/3 | 0/3 | 0/3 |

Decisions taken from this: start at **Fast** (QAM16 10/16 passed every room/noise case tested), climb to **Turbo**
(QAM64 11/16, 10 dB room) and **Ludicrous** (QAM64 13/16, clean rooms), skip QAM64 14/16 and QAM256; use
128–256-symbol frames for bulk to amortise the 0.55 s preamble and receipt; cap receipts at the 4-symbol QPSK 3/16
mode (48 B capacity).

Sources for the modem layer (vendor docs):
- ROBUSTO README & mode tables — <https://github.com/aicodix/robusto>
- sonance README (adaptive OFDM, RaptorQ transport, claimed 2–16 kbps) — <https://github.com/sjqtentacles/sonance>
- ggwave README (FSK, 8–16 B/s, 140 B) — <https://github.com/ggerganov/ggwave>

## 2. Encryption & key derivation

- **OWASP Password Storage Cheat Sheet** (checked 2026-12-19): "If FIPS-140 compliance is required, use PBKDF2 with a
  work factor of 600,000 or more and set with an internal hash function of HMAC-SHA-256."
  <https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html>
  → `KDF_ITERATIONS = 600000`, SHA-256, 16-byte-class salt string, AES-256-GCM output key.
- **MDN `AesGcmParams`** (fetched 2026-12-19): `iv` "must be unique for every encryption operation carried out with
  a given key […] The AES-GCM specification recommends that the IV should be 96 bits long […] Note that the IV does
  not have to be secret, just unique." <https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams>
  → 12-byte random IV per frame, stored on the wire; `additionalData` binds the frame to its capacity; 128-bit tag.
- **WebCrypto API**: `deriveKey` (PBKDF2 → AES-GCM, non-extractable) and `encrypt/decrypt`; available in browsers and
  Node ≥ 20 (`globalThis.crypto.subtle`), which is why the same `crypto.js` runs in the app and in tests.
- **Passphrase-authenticated exchange (PAKE)** — J-PAKE, OPAQUE, SPAKE2 (e.g. the J-PAKE paper,
  <https://www.dcs.warwick.ac.uk/~fenghao/files/J-PAKE-journal.pdf>) would avoid offline guessing and add forward
  secrecy, but needs a handshake and richer crypto than WebCrypto ships. Chosen for this version: passphrase → KDF
  → AEAD, with an explicit offline-guessing warning and a "change passphrase" control. (v0.2 replaces typed
  passphrases with generated six-word room codes and Change room — see §6.) PAKE is listed as future work.
- **Why not RSA?** RSA-2048 ciphertexts/signatures are 256 B; the receipt frame is 48 B and a 4-symbol text frame
  is 128–320 B, so RSA would force bigger, slower frames, and RSA alone gives no confidentiality without hybrid
  encryption. ECDH P-256 or PAKE is the right "no shared secret" direction; for a shared-secret design, symmetric
  AEAD is the whole tool needed. (Also recorded in the project's earlier Q&A.)

## 3. Audio notes

- **MediaRecorder codec matrix** (search, 2026-12-19): Chrome/Firefox/Edge record `audio/webm;codecs=opus`;
  Safari 14.1–18.3 only `audio/mp4` (AAC), Safari 18.4+ also webm. Pick a supported type at runtime with
  `MediaRecorder.isTypeSupported` — candidates used in `js/app.js`:
  `audio/webm;codecs=opus`, `audio/webm`, `audio/mp4`, `audio/ogg;codecs=opus`.
  Sources: MDN `isTypeSupported`, LambdaTest "MediaRecorder: Browser Support, Codecs" page, DEV "Local-First Voice
  Recording in the Browser".
- **Low bitrate Opus**: `audioBitsPerSecond: 16000` is a common speech setting in browser voice-note snippets
  (e.g. Baidu cloud voice guide uses `{ mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 16000 }`).
  Chrome honours it (defaults ≈ 64–128 kbps); Safari may ignore the hint — the app checks the final blob size
  against the 65,000-byte message cap and refuses oversize notes with a clear message.
- Chosen limits: max 15 s recording, preview dialog with size and estimated airtime, format byte in the payload,
  `Blob` → `data:` URL stored in history.

## 4. Prior art & landscape

- **Undertone** — open-source encrypted texts over sound in the browser (ggwave-style, single text messages):
  <https://github.com/sparkyniner/undertone>; coverage: CyberInsider, "New open-source tool sends encrypted messages
  offline using sound". Closest existing project; text-only.
- **ggwave** (FSK data-over-sound), **libquiet / quiet-js** (2016–2021; Safari receiver unsupported per its README),
  **sonance** (Rust adaptive OFDM, fountain coding, encryption handshake), **ROBUSTO** (C++ OFDM, frozen air
  interface, Rattlechan's modem), **cyrinx** (Swift/C research prototype, measured 36–65 kbps laptop↔phone
  close-range PHY, transport integration pending).
- **Offline messengers**: Briar (mesh/P2P, Tor, Android), Bridgefy (Bluetooth mesh, Signal protocol), bitchat
  (BLE mesh, 2025), Meshtastic (LoRa hardware), OSHI / Airhop comparisons (2026).
- **Branding takeaway** (details in [BRAND.md](BRAND.md)): the space splits into one-word nature/radio names and
  technical README-first projects; nobody owns the warm tin-can-phone story. Name checks: `humgram` — npm 404, zero
  GitHub repositories, no software product in search results; an empty GitHub user account exists.

## 5. Decisions log

| Question | Decision | Why |
| --- | --- | --- |
| Modem | ROBUSTO wasm | fastest decode, best simulated robustness per kbit, prebuilt 44.1/48 kHz, 0BSD |
| Speed | larger frames + plan optimiser + 5 tiers + start at Fast | 9 KB photo 19 s on Fast vs 25 s before; up to 2× on clean links |
| Burst pipelining (one receipt per 4 frames) | skipped | measured gain ≈ 0–5% over simply using larger frames; more state, worse retry granularity |
| Encryption | PBKDF2 600k → AES-256-GCM per frame, everything inside ciphertext | fits existing frames (28 B overhead; receipt still 4 symbols), no new dependencies |
| Identities on air | fixed preamble call sign `HUMGRAM`; name inside ciphertext | hides who is talking; no wire change needed in modem |
| Voice notes | MediaRecorder → Opus/WebM (AAC/MP4 on Safari), 16 kbps hint, 15 s cap | native, no deps, fits ~30–40 KB notes; preview shows honest airtime |
| Photos | ≤ 420 px, JPEG, target 16 KB, cap 48 KB | quality bump from the earlier 14 KB/360 px target now that frames are larger |
| Audio files (not recorded) | not supported | re-encoding arbitrary MP3/OGG to Opus needs WebCodecs/worker plumbing; voice notes cover the use case |
| Brand | **Humgram** ("Sound is the wire.") | unique, unclaimed, warm; tin-can-string heritage fits the product |

## 6. v0.2 addendum — room codes, badges and the rooms pass (2026-12-19)

Collected during the Wave 0 research for v0.2. Sizes and licences of the word lists other than BIP-39, and the
QR/`BarcodeDetector` support note, come from that survey; the BIP-39 facts are verified in the repo
(`tests/rooms.test.mjs` checks the embedded list's SHA-256 against upstream, and `js/wordlist-bip39.LICENSE`
carries the upstream notice). No new acoustic measurements were made for v0.2 — the modem, tiers and media limits
from §1–§4 are unchanged.

### 6.1 Word lists compared

| List | Words | Bits per word | Words for ~66 bits | Licence | Notes |
| --- | --- | --- | --- | --- | --- |
| **BIP-39 English** (picked) | 2,048 | 11.0 | **6** (66 bits) | MIT (bitcoin/bips) | common English words; the first four letters tell words apart; the standard list wallets already use |
| EFF short list | 1,296 | ≈ 10.3 | 7 (≈ 72 bits) | CC BY 3.0 (attribution) | 3–4 letter words, quick to type |
| EFF long list | 7,776 | ≈ 12.9 | 6 (≈ 78 bits) | CC BY 3.0 (attribution) | longer, more memorable words |
| PGP word list | 512 (256 even + 256 odd) | 8.0 | 9 (72 bits) | no clear permissive licence | two-syllable words meant for reading fingerprints aloud |

Decision: BIP-39 English. MIT licence, no attribution burden in the UI, 11 bits per word gives a clean 66 bits at
six words, and the list is unmodified upstream data we can hash-check in a test. The EFF lists are fine lists but
add an attribution requirement and a different word count for the same security; the PGP list is built for reading
aloud, not typing, and its licence is unclear.

### 6.2 Why six words (66 bits), not five (55 bits)

- Five words × 11 bits = 55 bits was the floor the Wave 0 research allowed. Six words = **66 bits**: 2,048× more
  guesses for an offline attacker (2^65 on average instead of 2^54), for one more short word to read and type.
- Each guess costs a full PBKDF2-HMAC-SHA256 evaluation (600,000 iterations per output block, and deriving 64 bytes
  evaluates two blocks). 66 bits is out of reach for offline guessing, so there is no reason to sit on the floor.
- The copy says six everywhere: Create always shows six words, Join rejects five or seven with "Enter all 6
  words.", and the docs' examples use six.
- Six lowercase words sit in a monospace label that wraps between words, so the longer code costs no layout change
  at 375 px.

### 6.3 Normalisation rules (`js/rooms.js`)

| Input | Result |
| --- | --- |
| `Abandon ABILITY able about above absent` | accepted → `abandon ability able about above absent` |
| spaces, tabs, newlines, `-`, `–`, `—`, `_`, `,` in any run between words (or around the ends) | treated as one separator; accepted |
| fewer or more than 6 tokens | rejected: "Enter all 6 words." (checked before word validity) |
| a token that is not a full list word (`aban`, `abandoned`, `zoooo`) | rejected: "Word N isn't a room word." (1-based, first bad token); the bad token is selected in the field |
| non-ASCII letters, including look-alikes (`Kite`, Cyrillic `а`, `é`) | rejected by the same rule — the ASCII check runs before lowercasing, so Unicode folding cannot turn a look-alike into a list word |

There is no fuzzy, prefix or edit-distance matching, and no Unicode normalisation step: the canonical form (six
lowercase list words, single spaces) is the only string that reaches the KDF, so the same six words typed
carelessly still open the same room.

### 6.4 Badge derivation memo

One PBKDF2 call, two halves:

- `bytes[0..31]` → AES-256-GCM key (non-extractable; the buffer is zeroed after import).
- `bytes[32..63]` (the tail) → never exposed; `badge = hex(SHA-256("humgram/v2 room badge" ‖ tail))[0..3]` (4 hex,
  shown uppercase as `Room 7F3A`), `roomId = hex(SHA-256("humgram/v2 room id" ‖ tail))[0..15]` (16 hex, storage
  only).

Why this shape:

- **Why split one PBKDF2 instead of deriving the badge from the key?** The badge is public (it is on screen), so
  it must not be a function of key material. Taking it from the second half, with its own hash prefix, means the
  public value and the AES key come from independent outputs of the same expensive derivation. The raw tail is
  never returned from `js/crypto.js`; only the two truncated hashes leave the module.
- **Why is the badge safe to show?** It is 16 bits and is used only for a human comparison. It is never used to
  accept, reject or decrypt anything, so a collision between two different room codes (about 1 in 65,536 per
  pair) cannot open a message — the wrong-room banner comes from frames that fail to open, not from badges.
- **Does the badge or roomId help an attacker guess the code?** No: checking a guess against either value costs a
  full PBKDF2 evaluation, exactly like checking it against a recorded frame's GCM tag — and the tag check is
  stronger (128-bit) and no more expensive. The roomId is 64 bits, never displayed, and only readable by someone
  who already has the plaintext history beside it in `localStorage`.
- **What about the KDF cache?** Caching avoids a second 600k derivation when the same code is derived twice.
  Cache keys are `hex(SHA-256("humgram/v2 cache key" ‖ UTF-8(code)))`, the full 64-hex digest, so the cache never
  holds the plaintext code; `forgetKeys()` clears it (Change room, failed gate attempt).
- **PBKDF2 split safety.** PBKDF2's output blocks are separate HMAC chains (`F(P, S, c, 1)`, `F(P, S, c, 2)`, …),
  so the two halves are computationally independent; hashes of the second half reveal nothing about the first.
  The domain prefixes (`"humgram/v2 room badge"`, `"humgram/v2 room id"`, `"humgram/v2 cache key"`) are distinct
  and none is a prefix of another, so no output can be reused as another. `deriveBits(512)` evaluates two PBKDF2
  blocks instead of one; an attacker's per-guess cost doubles with it.

### 6.5 QR hand-off — backlog, not in v0.2

Typing six words works in every browser today, so QR pairing waits. Candidates from the Wave 0 survey:

- **Encoder:** `qr-creator` (MIT, ≈ 12 KB) or `uqr` (MIT, ≈ 27.5 KB). Either would be a vendored copy, not a
  runtime dependency; the QR would carry the canonical six-word code (no URL, same rule as Share).
- **Scanner:** the browser `BarcodeDetector` API (MDN: <https://developer.mozilla.org/en-US/docs/Web/API/BarcodeDetector>)
  was, as surveyed in Wave 0, available on Android Chrome only — not on iOS Safari or Firefox. A scan button would
  therefore need the typed/pasted path as the primary one everywhere else.

### 6.6 Prior art (room codes and offline messengers)

Wave 0 surveyed these projects alongside the room-code work. Links are the projects' public pages/repositories
(not re-fetched while writing this addendum):

| Project | What it is | What we took / didn't take |
| --- | --- | --- |
| **bono.chat** — <https://bono.chat> | live web chat that pairs with a room code plus a spoken secret, shows a five-word confirmation code (SAS), and uses CPace with a relay | closest prior art for "a code that starts a room" — the survey recorded its room-code + spoken-secret flow and five-word control code. Unlike Humgram it needs a relay/server and voice, and is chat-only; our six words are the whole secret and everything stays acoustic |
| **Magic Wormhole** — <https://github.com/magic-wormhole/magic-wormhole> (docs: <https://magic-wormhole.readthedocs.io/>) | one side shows a short human-readable code, the other types it; the code bootstraps a PAKE (SPAKE2) | the "one phone shows a code, the other phone types it" pattern. We keep a handshake-free offline KDF and no server; PAKE stays future work |
| **PairDrop** — <https://pairdrop.net/> (source: <https://github.com/schlagmichdoch/PairDrop>) | browser file sharing on the local network; no install, no account, plain friendly UI | zero-install, plain-worded onboarding; not its pairing model (we need a shared secret, not just proximity) |
| **bitchat** — <https://github.com/permissionlesstech/bitchat> | BLE mesh chat with no accounts or internet | casual, direct naming and copy for an offline messenger |
| **Briar** — <https://briarproject.org/> | peer-to-peer messenger over Tor or local mesh | calm, exact privacy claims instead of cyber-neon |

### 6.7 Decisions driven by Wave 0 (T0.1–T0.5)

| Decision | Driven by | Why |
| --- | --- | --- |
| Generated six-word room codes; no typed passphrases | T0.4, Wave 0 | 66 random bits beat a human-invented passphrase; one phone creates, the other joins |
| Cut the custom-secret field from the gate | T0.1, T0.3 | a second way to enter a secret adds a decision on first run; room codes are passphrases, and Change room makes a fresh code |
| "Your name" replaces "Call sign" | T0.1, T0.2, T0.3 | "call sign" is radio jargon and collided with the modem's fixed preamble call sign `HUMGRAM`; the field is optional, blank = Guest, 24 UTF-8 bytes measured in bytes everywhere (fixes the UTF-16 `.length` mismatch) |
| Uniform `% 2048` generation from the BIP-39 list | T0.4 | 65,536 = 2,048 × 32, so modulo is exactly uniform without rejection sampling |
| Badge = 4-hex fingerprint both phones show; banner never claims "wrong key" | T0.1 | the badge is a human comparison only (16 bits, never a security decision); the banner reports what this phone observed (heard, couldn't open), shows `Room ····` for the peer, and is throttled to once per 8 s |
| Per-room history keyed by 16-hex roomId; legacy history set aside in `earlier` | T0.1, Wave 0 | switching rooms must not mix histories; old `humgram.v2.history` is preserved (never shown) rather than dropped; the code is never a storage key |
| Taste pass without a rebrand (custom voice player, listening ribbon, 980 px desktop, one Save) | T0.5 | native audio chrome, low-contrast meta text, centred sonar art and competing Settings actions were the flagged craft gaps; mark, palette, air strip and bubbles stay |
