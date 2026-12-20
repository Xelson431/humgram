# Contributing to Humgram

Thanks for helping. Humgram is deliberately small: plain HTML/CSS/ES modules, zero runtime dependencies, no build
step. Keep it that way unless a change truly needs more.

## Setup

1. Fork and clone.
2. Serve the folder: `npm run serve` (→ http://localhost:8080) or `npm run serve:https` for LAN/phone testing.
3. Node 20+ for the tests: `npm test`. No install step — there is no `node_modules`.

## Tests

| Command | What it covers |
| --- | --- |
| `npm test` | `node --test`: **46 tests** — protocol (21), crypto (9), room codes (7), modem loopback (9). This is what CI runs. |
| `NODE_PATH=$(npm root -g) node tests/e2e/browser_check.mjs --out tests/e2e/out --base https://localhost:8123/` | Playwright + Chromium end-to-end (**116 checks**, about 2 minutes). Needs the HTTPS server running (`npm run serve:https`), a global Playwright install, and is run by hand — CI does not run it. |
| `node tools/serve_https.mjs` | LAN HTTPS server used by phones and the e2e run. |

What the Node tests cover, file by file:

- `tests/protocol.test.mjs` — layout constants, inner-frame round trips and validation, the 24-byte UTF-8 name
  limit across planner / frame builder / send job, name cleanup, chunk planning, reassembly, timeouts, the link
  ladder.
- `tests/crypto.test.mjs` — seal/open round trips, tampering, fresh IVs, receipts, badge and room id derived from
  one 64-byte PBKDF2 output, legacy key parity, and the hashed-code cache cleared by `forgetKeys()`.
- `tests/rooms.test.mjs` — the embedded word list is the BIP-39 English list verbatim (SHA-256 checked), uniform
  generation, normalisation accept/reject rules with word positions.
- `tests/modem_loopback.test.mjs` — sealed frames through the channel simulator on every tier, including a
  photo-sized payload, a voice note, a 24-byte multi-byte sender name, wrong keys and tampered frames.

The browser check drives the real page from a fake microphone: gate tabs and join validation, the room badge and
presence line, encrypted text / photo / voice arriving, the voice player (play, pause, seek), sending with Cancel
and Retry, the no-reply failure ladder, the wrong-room banner and Change room, queued sends, per-room history
(LRU, legacy migration, storage full), reload, Settings, layout at phone and desktop widths, and no console
errors. Its later sections run in fresh browser contexts: wrong-room banner and Change room, failure path,
persistence edges, cancel-while-waiting plus queue, and Create-room microphone-blocked-then-allowed. Screenshots
land in `tests/e2e/out/` (git-ignored); curated ones live in `docs/screenshots/`.

Run the relevant tests before opening a PR; include `node --test` output. For UI work, an optional motion check
(only if you have the `design-taste-frontend` skill installed locally — the script is not part of this repo):
`node ~/.agents/skills/design-taste-frontend/scripts/motion-lint.mjs style.css js/app.js`.

## Invariants (please do not break casually)

- **Wire format v2 is tested and documented** in [docs/PROTOCOL.md](docs/PROTOCOL.md). Changing frame layout, KDF,
  AAD or planning means bumping `INNER_VERSION` / the storage namespace and updating the protocol + crypto tests and
  the docs in the same PR. The v0.2 name-field widening (9 → 24 UTF-8 bytes) is additive: frames with names of 9
  bytes or fewer must keep opening in both directions.
- **Room codes are secrets.** Never log a code, put it in a URL, page title, Share text, error, toast, data
  attribute or storage. Drop it from memory once the key is derived; clear keys and cached derivations with
  `forgetKeys()` on Change room and on a failed gate attempt. `sessionStorage` is never written.
- **The canonical room code is the only KDF input.** `normalizeRoomCode` (`js/rooms.js`) produces six lowercase
  BIP-39 words joined by single spaces; only that string reaches `deriveRoomKey`. Keep the word list verbatim
  (`tests/rooms.test.mjs` checks its hash) and keep generation exactly uniform (`% 2048`, 65,536 = 2,048 × 32).
- **Badge and roomId formulas are fixed** ([docs/PROTOCOL.md](docs/PROTOCOL.md)): one PBKDF2 `deriveBits(512)`
  over the canonical code (600,000 iterations, salt `"humgram/v2 passphrase"`); key = `bytes[0..31]` (AES-256-GCM,
  non-extractable); badge = 4 hex of `SHA-256("humgram/v2 room badge" ‖ bytes[32..63])`; roomId = 16 hex of
  `SHA-256("humgram/v2 room id" ‖ bytes[32..63])`. Never expose the raw tail; never use the badge for anything but
  display; never key storage by the room code; key the KDF cache by a hash of the code, not the code.
- **Names are capped at `NAME_MAX` 24 UTF-8 bytes** and measured in UTF-8 bytes everywhere (planner, frame
  builder, send job, UI) — never JavaScript's UTF-16 `.length`. Strip Unicode Cc/Cf control characters and trim on
  input and again on received names; blank shows as Guest.
- **Per-room history is keyed by the 16-hex roomId**, never the code. Legacy `humgram.v2.history` stays in
  `earlier` (never rendered, never merged); `earlier` is never a room id.
- **The v0.2 design specs in `docs/design/` are normative** for copy and UI: [`rooms-ux.md`](docs/design/rooms-ux.md)
  (flows, states, exact strings) and [`taste-pass.md`](docs/design/taste-pass.md) (tokens, motion, components). If
  you change a label, a flow or a motion rule, update the spec in the same PR.
- **Everything that leaves the speaker is sealed** — text, photo, voice, receipts, sizes, sender name. Do not add a
  plaintext frame type or log plaintext into the audio path. Modem preamble call sign stays the constant `HUMGRAM`.
- **No external network calls at runtime.** The app must work from a static folder with no internet: no CDNs, no
  web fonts, no telemetry.
- **No new runtime dependencies** unless discussed in an issue first (browser APIs, the vendored ROBUSTO wasm and
  the embedded BIP-39 word list are the stack).
- **Do not edit `vendor/robusto/*.wasm`.** They are upstream artifacts; if upstream changes, update the files,
  `vendor/robusto/UPSTREAM.md`, and the sha256 hashes together. The BIP-39 word list and its licence notice
  (`js/wordlist-bip39.js`, `js/wordlist-bip39.LICENSE`) likewise stay verbatim.
- Accessibility and layout basics stay: keyboard reachable controls, visible focus, `aria-label` on icon buttons,
  ≥ 24 px targets, no horizontal scroll at 375 px, `prefers-reduced-motion` respected.

## Code style

- ES modules, no semicolon-free gimmicks, 2-space indent in JS/HTML/CSS, single quotes in JS.
- Keep `protocol.js`, `crypto.js` and `rooms.js` pure (no DOM, no engine calls) so they run in Node tests.
- Comments explain *why*; magic numbers get a named constant and, if protocol-related, a line in the docs.
- Prefer deleting code to adding a flag.

## Pull requests

- One topic per PR; describe the change, how you tested it, and any trade-off.
- UI changes: attach a before/after screenshot at 390 px and 1280 px.
- Protocol/crypto changes: say what an attacker records before vs after.
- By contributing you agree your contributions are licensed under the MIT licence (see [LICENSE](LICENSE)) and you
  follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Good first issues

- Try it on real phones and report range/room results (a tiny table of phone pair, distance, tier reached).
- QR hand-off for room codes: a vendored encoder (`qr-creator` or `uqr`, MIT) with the typed code as the fallback
  everywhere, since `BarcodeDetector` is not available on all browsers — see [docs/RESEARCH.md](docs/RESEARCH.md) §6.
- A `docs/RESEARCH.md` follow-up: test a PAKE handshake (SPAKE2/J-PAKE) as an optional no-preshared-secret mode.
- Improve Safari voice-note bitrate handling (re-encode via `decodeAudioData` + `MediaRecorder` if needed).
- Waveform preview for incoming voice notes, photo captions, PWA manifest/offline shell.
