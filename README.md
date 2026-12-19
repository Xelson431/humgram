<p align="center">
  <img src="assets/brand/mark.svg" width="88" alt="Humgram" />
</p>

<h1 align="center">Humgram</h1>

<p align="center"><strong>Sound is the wire.</strong><br />
Encrypted text, photos and voice notes between nearby devices — carried by sound, sealed with a passphrase.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0b5f4a.svg" alt="License: MIT" /></a>
  <a href="#tests"><img src="https://img.shields.io/badge/tests-31%20node%20%2B%2037%20browser%20passing-0b5f4a.svg" alt="Tests passing" /></a>
  <img src="https://img.shields.io/badge/dependencies-none-0c1f18.svg" alt="No dependencies" />
  <img src="https://img.shields.io/badge/backend-none-0c1f18.svg" alt="No backend" />
</p>

![Humgram on two phones](docs/screenshots/chat-photo-voice.png)

Humgram is a static web app. Two devices in earshot talk to each other by playing an acoustic OFDM signal from one
speaker into the other's microphone. No Wi-Fi, no Bluetooth, no accounts, no server. Every frame is encrypted with
AES-256-GCM from a passphrase both sides type first — a listener (human or machine) can record the sound, but without
the passphrase all they have is noise.

- **Sealed by default.** Text, photos, voice notes, receipts, sender names and sizes are all inside the ciphertext.
  The modem preamble is a fixed call sign, so the waveform does not even tell who is talking.
- **Three kinds of media.** Text messages, compressed photos (≤ 420 px, ≤ 16 KB) and recorded voice notes
  (Opus/WebM, up to 15 s) — each with a preview, size and honest airtime estimate before you send.
- **Fast for what it is.** Five adaptive tiers from Safe to Ludicrous (QPSK → QAM64, 1.8 → 8.7 kbps peak incl.
  receipts). A 9 KB photo takes ~19 s on Fast, ~13 s on Turbo, ~10 s on a clean Ludicrous link. The link starts at
  Fast, climbs after two clean sends, and steps down when a reply goes missing.
- **Zero dependencies, no build step.** Plain HTML, CSS and ES modules; the ROBUSTO modem is vendored as WebAssembly.
  Chat history lives in `localStorage`; nothing leaves the device except sound.

| Gate | Sending | Desktop |
| --- | --- | --- |
| ![Gate](docs/screenshots/gate.png) | ![Sending](docs/screenshots/chat-sending.png) | ![Desktop](docs/screenshots/desktop.png) |

## Try it

```bash
git clone <your-fork> humgram && cd humgram
npm run serve            # python3 -m http.server 8080 → http://localhost:8080
```

- **One laptop demo:** open `http://localhost:8080` in two browser windows side by side. Pick the **same passphrase**
  in both, tap **Go on air** in both, and send — one window's speaker is the other's microphone.
- **Two phones on the same Wi-Fi:**

  ```bash
  npm run serve:https    # node tools/serve_https.mjs → https://<your-LAN-ip>:8123/
  ```

  Phones only allow microphone access on HTTPS, so this helper serves the folder over TLS with a self-signed
  certificate covering your Mac's LAN IP (stored in `.certs/`, regenerated if the IP changes). On the phone accept
  the warning once (iOS Safari: *Show Details → visit this website*; Android Chrome: *Advanced → Proceed*), then
  allow the microphone. Typing the bare `192.168.x.x:8123` also works: plain HTTP on that port redirects to HTTPS.
  Any static HTTPS host works just as well — the whole app is the folder.

Then on both devices: choose a call sign (up to 9 characters), choose a **passphrase of at least 8 characters**
(use a few random words — it's the only secret), and tap **Go on air**. Keep the phones within arm's reach in a
quiet room. Send a message, attach a photo, or hold the mic button to record a voice note.

## How it works

```
 text / photo / voice note
        │
        ▼
 protocol.js ── chunks + inner frame ──┐
   tiers, receipts, retry, cooldown    │  inner = [header 18 B][sender name][chunk data][§ pad]
        ▲                               ▼
        │                    crypto.js ── AES-256-GCM(key from PBKDF2(passphrase)) ── wire frame
        │                               │
        │                               ▼
        │                    ROBUSTO wasm encoder (OFDM, 300–2700 Hz) ──▶ speaker
        │                                                                  ≈  the room  ≈
        │                    ROBUSTO wasm decoder ◀── AudioWorklet tap ◀── microphone
        │                               │
        └── Reassembler ◀── decrypt ◀── wire frame
```

- **Modem (PHY):** [ROBUSTO](https://github.com/aicodix/robusto) — 320 OFDM tones between 300 and 2700 Hz, polar
  codes with 32-bit CRCs, QPSK to QAM64, 41/300 s symbols (7.5 Hz tone spacing, 320 tones centred at 1500 Hz).
  Frames are 4–256 payload symbols; a fixed preamble carries a call sign and mode.
- **Link tiers:** each tier is a ROBUSTO modulation/code-rate pair. The planner picks, per chunk, the frame size and
  split that finish soonest (including one 1.1 s sealed receipt per frame), so small texts stay one 4-symbol frame
  and big media use fewer, fuller frames.

  | Tier | ROBUSTO mode | Bytes/symbol | Peak incl. receipts | 9 KB photo | Proven on the channel sim |
  | --- | --- | --- | --- | --- | --- |
  | Safe | QPSK 8/16 | 32 | 1.8 kbps | 43 s | room + 5 dB noise, multipath |
  | Standard | QAM16 8/16 | 64 | 3.6 kbps | 23 s | room + 5 dB noise, multipath |
  | **Fast** (start) | QAM16 10/16 | 80 | 4.4 kbps | 19 s | room + 5 dB noise, multipath |
  | Turbo | QAM64 11/16 | 132 | 7.3 kbps | 13 s | room + 10 dB noise, multipath |
  | Ludicrous | QAM64 13/16 | 156 | 8.7 kbps | 10 s | clean room with multipath, no added noise |

  Start at **Fast**. Two clean deliveries in a row climb one tier (Turbo, then Ludicrous); a missing receipt is
  retried once, then the link steps down a tier and restarts the message, with a 4-clean-send cooldown before it
  probes upward again. Short texts are a single 4-symbol frame: ~1.1 s on air + ~1.1 s receipt ≈ 2.3 s end to end.
- **Framing:** every modem payload is filled by an encrypted frame: `iv(12) ‖ AES-256-GCM(ciphertext ‖ tag 16)`.
  Inside sits the inner frame: an 18-byte header (type, message id, chunk index/count, chunk length, total length,
  sender-name length), the sender's name, the chunk bytes, zero padding. The complete layout is in
  [docs/PROTOCOL.md](docs/PROTOCOL.md).
- **Receipts & retry:** the receiver answers each chunk with a sealed receipt carrying the next expected chunk index.
  Sender and receiver are half-duplex (mic muted while playing). Timeout 2.6 s → resend → step down tier.
- **Photos:** canvas downscale (≤ 420 px long edge) and JPEG quality ladder until ≤ 16 KB (hard cap 48 KB).
- **Voice notes:** recorded with `MediaRecorder` (Opus in WebM on Chrome/Firefox/Android, AAC in MP4 on Safari),
  bitrate requested at 16 kbps, capped at 15 s, with a preview dialog showing size and estimated airtime. On the wire
  the note is one format byte + the container bytes, sealed like any other chunk.
- **Air strip:** the oscilloscope under the header draws the outgoing signal's actual envelope while transmitting,
  a receipt pulse, or the live microphone level.
- **History:** last 400 messages in `localStorage` (photos/voice notes as data URLs). Cipher state lives only in
  memory; the passphrase is kept in `sessionStorage` for the tab and never written to disk.

## Security

Short version: **without the passphrase, the sound is noise.** Rolled-up details:

- **Key:** `PBKDF2-HMAC-SHA256(passphrase, "humgram/v2 passphrase", 600,000 iterations)` → **AES-256-GCM** key
  (WebCrypto, non-extractable). 600k is OWASP's current recommendation for PBKDF2-SHA256.
- **Frames:** fresh random 96-bit IV per frame, 128-bit authentication tag, AAD binds the frame to its modem capacity.
  Plaintext length always equals capacity − 28, so frame sizes reveal nothing about the plaintext. Type, message id,
  chunk fields, total length and **sender name are inside the ciphertext**. A fixed preamble call sign (`HUMGRAM`)
  replaces personal identities on the wire.
- **Receipts are encrypted too** — they cannot be forged or replayed for another message.
- **A wrong passphrase opens nothing**; a frame that fails authentication is dropped and the UI hints at a
  passphrase mismatch.
- **What it does not hide:** that a transmission is happening, when, and its rough size (frame count and mode are
  visible in the waveform). Jamming/denial of service is out of scope. The passphrase is not forward-secret
  (changing it later doesn't protect old recordings if the old one was weak). Chat history on the device is plaintext
  in `localStorage`. A weak passphrase can be brute-forced offline from a recording — use 4+ random words.
  Self-signed HTTPS is a dev convenience; a LAN attacker could try to MITM the page itself, so use a trusted host if
  that matters.

Full threat model, parameters and reporting process: [SECURITY.md](SECURITY.md).

## Limits (read before expecting magic)

- **It's a room, not a network.** Arm's length to a couple of metres in a quiet room; loud music, talking and big
  echoes hurt (the tier ladder steps down; Ludicrous only lives on clean links). Half-duplex: one talks, the other
  answers with a receipt.
- **Voice notes are short.** Air is slow: a 15 s note is 30–40 KB and takes a couple of minutes. Keep notes to a few
  seconds. On browsers that ignore the 16 kbps request (some Safari builds), recordings can exceed the 65 KB message
  cap — Humgram refuses them with a size message rather than sending junk.
- **Photos are thumbnails** (≤ 420 px, JPEG). No video, no files, no calls.
- **One shared room per passphrase.** Anyone who knows a passphrase can read, send and acknowledge; receipts prove
  *someone* with the passphrase received a message, not who.
- **iOS/Safari** follows the same audio-start rules as ROBUSTO's own page (mic first, fresh context after backgrounding).
  Chrome and headless Chromium were tested here; real phone-to-phone acoustics are the one thing CI cannot prove.

## Tests

```bash
npm test        # node --test → 31 tests
```

- `tests/protocol.test.mjs` (18) — inner frame layout, planning optimization, reassembler, sender state machine,
  link ladder + cooldown, audio format helpers.
- `tests/crypto.test.mjs` (5) — PBKDF2 defaults, seal/open round trip, fresh IVs, tamper rejection, sealed receipts.
- `tests/modem_loopback.test.mjs` (8) — real ROBUSTO WebAssembly frames through `tests/chansim.mjs` (band-pass,
  multipath, clock offset, noise): all five tiers deliver sealed text; 9 KB photos through room noise with zero
  retries; voice payload; harsh-channel retries; wrong passphrase & tampering fail; sealed receipts; 44.1 kHz modules.

**Browser end-to-end** (Playwright + Chromium; server on :8123, e.g. `npm run serve:https`):

```bash
NODE_PATH=$(npm root -g) node tests/e2e/browser_check.mjs --out tests/e2e/out --base https://localhost:8123/
```

Builds a real fixture with the modem (a text frame, a 7 KB JPEG, a short WAV voice note — all sealed), injects it as
the page's microphone stream (`getUserMedia → MediaStream → AudioWorklet`, same path a real mic takes) and drives the
UI: 37 checks covering the gate (short passphrase refused), encrypted text/photo/voice decoded and rendered, duplicate
suppression, outgoing send states, settings, photo preview + cancel, recording a voice note → preview → send, no
horizontal overflow at 390 px, ≥ 24 px touch targets, named buttons, 720 px desktop frame, history persistence with
interrupted sends coming back retryable, passphrase kept for the tab session only, zero console errors.

## Files

```
index.html            gate + chat markup, dialogs
style.css             design tokens and all styles
js/protocol.js        inner frames, chunk planner, Reassembler, OutgoingJob, LinkTier (pure, tested)
js/crypto.js          PBKDF2 + AES-256-GCM seal/open (WebCrypto)
js/modem.js           ROBUSTO wasm wrapper + call-sign helpers
js/audio.js           AudioContext, getUserMedia, AudioWorklet tap, playback
js/app.js             UI, air strip, encrypted TX/RX, photos, voice notes, persistence
assets/brand/         mark.svg, logo.svg, favicon.svg, palette.json
vendor/robusto/       ROBUSTO wasm modules (44.1 / 48 kHz) + 0BSD LICENSE + UPSTREAM.md
tools/serve_https.mjs LAN HTTPS static server (self-signed cert) for phone testing
tests/                Node tests, channel simulator, e2e browser check
docs/                 PROTOCOL.md, SECURITY (root SECURITY.md), BRAND.md, RESEARCH.md, screenshots
```

## Docs

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — wire format, chunk planning, receipts, adaptive link.
- [SECURITY.md](SECURITY.md) — threat model, crypto parameters, what is and isn't hidden.
- [docs/RESEARCH.md](docs/RESEARCH.md) — the research and measurements behind the choices, with sources.
- [docs/BRAND.md](docs/BRAND.md) — name, voice, logo, palette, and how other projects in this space present themselves.
- [CONTRIBUTING.md](CONTRIBUTING.md) — dev setup, test rules, protocol invariants.

## Credits & prior art

- Modem: [ROBUSTO](https://github.com/aicodix/robusto) © 2026 Ahmet Inan, 0BSD — vendored unmodified (see
  [vendor/robusto/UPSTREAM.md](vendor/robusto/UPSTREAM.md)).
- Idea ancestors worth knowing: ggwave, libquiet/quiet-js, sonance, and Undertone — all explore data over sound;
  Humgram adds passphrase-sealed payloads and receipts, photo and voice-note media, and an adaptive five-tier link.
- Humgram app code and docs: MIT, © 2026 Humgram contributors.
