# Changelog

All notable changes to Humgram are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.0] — 2026-12-19

"Rooms & Taste": start a chat by creating a room and sharing six words, see why a send failed, and a visual and
motion pass over the whole app. The v2 wire format is unchanged; the sender-name field is widened.

### Added

- **Rooms.** The gate is now **Create a room** (default) or **Join a room**. Create generates a six-word room code
  from the BIP-39 English word list (2,048 words, embedded in `js/wordlist-bip39.js`, MIT), with **Copy** and
  **Share** (text only, never a URL). Join takes the six words pasted or typed: capitals and dashes don't matter;
  errors say "Enter all 6 words." or "Word N isn't a room word." Every code is drawn uniformly from the browser's
  secure random source (`% 2048`; 65,536 = 2,048 × 32), so a room code carries 66 bits. New `js/rooms.js`.
- **Room badge and presence.** After joining, the header shows a four-character badge (e.g. `Room 7F3A`) and a
  presence line ("Waiting to hear the other phone." / "Last heard from … HH:MM"). A **wrong-room banner** appears
  when the other phone's sound is heard but can't be opened: this phone's badge, `Room ····` for the peer,
  "Change room". It never claims "wrong key" and re-shows at most once per 8 s.
- **Change room.** From Settings (lands on Create with a fresh code) or from the banner (lands on Join). Stops the
  session, marks an in-flight send as cancelled, clears derived keys with `forgetKeys()`; history, name and link
  tier are kept.
- **Send lifecycle.** Queued → Sending… Ns (countdown, **Cancel**) → Waiting for receipt… (**Cancel**) → Delivered,
  failed, or "Not sent — cancelled" (**Retry**). After a second failed send in a row, the failure copy adds
  "Still no reply? Reload this page on both phones." Incoming multi-chunk messages show a "Receiving… 2 of 3"
  placeholder that is swapped in place when complete.
- **Per-room history.** Messages and media are stored per room in `humgram.v2.rooms`, keyed by a 16-hex room id
  (never the room code), last 10 rooms (least recently written evicted), up to 400 messages per room.
- **One derivation for key, badge and room id.** A single PBKDF2-HMAC-SHA256 call (600,000 iterations, salt
  `"humgram/v2 passphrase"`) now derives 512 bits: the first 256 are the non-extractable AES-256-GCM key; the
  other 256 never leave `js/crypto.js` and are hashed with distinct labels into the 4-hex room badge and the
  16-hex room id. The KDF cache is keyed by a SHA-256 digest of the code, never the code itself.
- **Custom voice-note player.** Play/pause/replay disc, timecode and seek bar replace the browser's native audio
  controls in voice bubbles and the preview dialog. Recording codec and limits are unchanged.
- **Taste and motion pass.** Higher-contrast secondary text and control borders, spring motion for dialogs,
  toasts, presses and bubbles with reduced-motion, reduced-transparency and more-contrast variants, a listening
  ribbon for the empty thread, toasts under the air strip, a single-Save Settings dialog, active/disabled send
  button states, a corner ribbon and a collapsed "How it works" on the gate, and a 980 px thread on wide screens.
- **Design specs** in `docs/design/rooms-ux.md` (flows, states, exact copy) and `docs/design/taste-pass.md`
  (tokens, motion, components).
- **Tests.** `tests/rooms.test.mjs` (7 tests) plus new crypto, protocol and loopback cases; the browser check now
  runs 116 checks in about 2 minutes, including wrong-room banner, failure ladder, persistence edges (LRU, legacy
  migration, storage full), cancel-while-waiting and queue, Change room, and the voice player.

### Changed

- **Gate and naming.** "Your name" replaces "Call sign": optional, blank shows as Guest, up to 24 UTF-8 bytes
  (control and format characters stripped). There is no passphrase or custom-secret field. The modem's fixed
  preamble call sign stays `HUMGRAM`.
- **Sender names on the wire: 0–24 UTF-8 bytes** (was 0–9). The inner frame stays version 2. Names of 9 bytes or
  fewer still interoperate with 0.1.0 phones in both directions. Names are measured in UTF-8 bytes in the
  planner, frame builder, send job and UI.
- **Header.** The room badge chip and the presence line replace the name chip, the `SEALED` chip, the status row
  and the "on air" toast.
- **Settings.** One full-width **Save** for the name; Room row with the badge and **Change room**; "Link speed"
  and "Fast — 4.4 kbps" in a collapsed disclosure; **Clear history** on its own row; a small
  "ROBUSTO 0BSD · AES-256-GCM" line. The modem/AES paragraph and the separate Apply button are gone.
- **Voice-note preview and bubbles** use the in-page player; the composer, dialogs and tier chip keep their
  behaviour.
- **Legacy storage.** On load, a valid `humgram.v2.callSign` is adopted into `humgram.v2.name` (if no name is
  stored) and removed. `humgram.v2.history` is moved once into a hidden `earlier` store (never shown, never
  merged) and deleted only after `humgram.v2.rooms` saves.
- **Docs.** README, SECURITY, PROTOCOL, RESEARCH, BRAND, CONTRIBUTING updated for rooms; screenshots refreshed.

### Removed

- The passphrase field, the "custom secret" idea from the plan, and the `sessionStorage` passphrase: nothing is
  written to `sessionStorage` any more, and a legacy `humgram.v2.passphrase` key is removed on load.
- The `me-chip` and `SEALED` header chips, the header status row, the on-air toast, the sonar empty-state art,
  and the old passphrase-era Settings controls (Change passphrase, Apply, Sound link box).

### Fixed

- Sender names are measured in UTF-8 bytes everywhere. The old code mixed UTF-16 code-unit counts with UTF-8
  byte limits, so names with emoji or accented letters could be miscounted.
- Received sender names are cleaned (Cc/Cf stripped) before display, like names typed on this phone.
- A too-long name (over 24 bytes) is refused under the field and focus returns there, before the microphone is
  requested; the same check guards Settings Save.
- Join errors point at the right problem: the first non-list word is selected by position; editing clears the
  error; switching tabs keeps the typed value.

### Security

- Room codes are never written to a URL, link, title, log, error, toast, data attribute or storage. The generated
  code is dropped from memory and the page once the key is derived, and a failed gate attempt calls
  `forgetKeys()` and discards the code.
- The raw second half of the PBKDF2 output (`bytes[32..63]`) never leaves `js/crypto.js`; the badge (16 bits,
  display only) and room id (64 bits, storage only) are domain-separated SHA-256 hashes of it. Learning either
  does not make guessing cheaper than testing a recorded frame's GCM tag.
- Generated room codes carry 66 bits of entropy (six BIP-39 words); the plain-English summary at the top of
  [SECURITY.md](SECURITY.md) is rewritten for the room model.

### Upgrade notes

- **No passphrase migration.** 0.1.0 passphrase rooms are not carried over; after updating, create a room on one
  phone and join it on the other. Old chat history is preserved under a hidden `earlier` entry and is not shown
  in any room. Your old call sign is kept as your name.
- **Both phones on 0.2.0 for names longer than 9 bytes.** 0.1.0 builds silently ignore frames whose name field
  is over 9 bytes; names of 9 bytes or fewer still work between versions.
- **Reload both phones after updating.** If a phone already had the page open, it is still running the old
  version until the page is reloaded.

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
