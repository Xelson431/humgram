# Changelog

All notable changes to Humgram are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] — 2026-12-19

First public release. The scratch prototype ("WaveChat") was rebuilt as **Humgram**.

### Added

- **Brand & identity**: Humgram name, tagline "Sound is the wire.", mark/lockup/favicon (`assets/brand/`), palette,
  brand guide (`docs/BRAND.md`), new gate and copy.
- **End-to-end encryption by default**: every modem payload is an AES-256-GCM frame keyed by PBKDF2-HMAC-SHA256
  (600,000 iterations) over the shared passphrase; fresh 96-bit IV per frame; AAD binds frame capacity. Message type,
  sizes, message ids, chunk fields and the sender's name are encrypted; sender name and per-frame metadata are in
  plaintext only in v1 and now hidden. Receipts are sealed too. Wrong passphrase opens nothing and raises a
  throttled hint. Passphrase is required at the gate (minimum 8 characters) and kept only in `sessionStorage`.
- **Fixed modem preamble**: every device transmits the constant call sign `HUMGRAM`; the human call sign travels
  inside the ciphertext.
- **Voice notes**: record (MediaRecorder; Opus/WebM, AAC/MP4 on Safari; 16 kbps request; 15 s cap), preview with size
  and airtime estimate, send sealed; received notes play inline in the chat bubble. Audio formats are tagged with a
  one-byte format code inside the encrypted payload.
- **Faster link**: five adaptive tiers (Safe, Standard, **Fast** start, Turbo, Ludicrous), 128/256-symbol frames for
  bulk transfers, and a chunk planner that picks the fastest chunking/frame-size split per message. Peak rates
  1.8 → 8.7 kbps incl. receipts; 9 KB photo ≈ 19 s on Fast, ≈ 13 s on Turbo, ≈ 10.5 s on Ludicrous. Two clean sends
  promote a tier; a failed send retries once and steps down a tier with a 4-send cooldown before climbing again.
- **Photos**: up to 420 px long edge, JPEG quality ladder, target ≤ 16 KB (cap 48 KB) — better quality at the same
  or lower airtime.
- **Open-source repository**: MIT licence, README, SECURITY.md, CONTRIBUTING.md, CODE_OF_CONDUCT.md, docs
  (PROTOCOL, RESEARCH, BRAND), GitHub Actions CI, issue templates, `.gitignore`, vendored-ROBUSTO provenance file.
- **LAN HTTPS helper** (`tools/serve_https.mjs`) with HTTP→HTTPS redirect on the same port.
- **Tests**: 31 Node tests (protocol, crypto, modem loopback through channel sims) + 37-check browser end-to-end
  (encrypted text/photo/voice from a fake microphone stream, recording flow, dialogs, layout, persistence).

### Changed

- Inner frame layout v2 (18-byte encrypted header, sender name, padding); storage keys moved to `humgram.v2.*`
  (no migration from the prototype).
- Short-passphrase error, photo/voice airtime estimates and tier chip now use the planning optimizer's numbers.

### Security

- Addresses the prototype's plaintext exposure, forged receipts, injected frames and replayable content (see
  [SECURITY.md](SECURITY.md) for what remains: traffic analysis, weak-passphrase offline guessing, no forward
  secrecy, plaintext on-device history, jamming out of scope).

### Known limitations

- Browser end-to-end runs in headless Chromium; real phone-to-phone acoustic range/throughput is untested here.
- Safari may ignore the 16 kbps hint; oversized recordings are refused with a message.
- No file transfer (images and recorded voice notes only); no multi-recipient addressing beyond "whoever shares
  the passphrase".
