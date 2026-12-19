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
  → AEAD, with an explicit offline-guessing warning and a "change passphrase" control. PAKE is listed as future work.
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
