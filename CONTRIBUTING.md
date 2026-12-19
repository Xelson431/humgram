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
| `npm test` | `node --test`: 31 tests — protocol state machine, crypto round trips, real modem frames through the channel simulator. |
| `NODE_PATH=$(npm root -g) node tests/e2e/browser_check.mjs --out tests/e2e/out --base https://localhost:8123/` | Playwright + Chromium end-to-end (37 checks): encrypted text/photo/voice from a fake microphone stream, recording, dialogs, layout, persistence. Needs the HTTPS server running and a global Playwright install. |
| `node tools/serve_https.mjs` | LAN HTTPS server used by phones and the e2e run. |

Run the relevant tests before opening a PR; include `node --test` output. Screenshots from the e2e run land in
`tests/e2e/out/` (git-ignored); curated ones live in `docs/screenshots/`.

## Invariants (please do not break casually)

- **Wire format v2 is tested and documented** in [docs/PROTOCOL.md](docs/PROTOCOL.md). Changing frame layout, KDF,
  AAD or planning means bumping `INNER_VERSION` / the storage namespace and updating the protocol + crypto tests and
  the docs in the same PR.
- **Everything that leaves the speaker is sealed** — text, photo, voice, receipts, sizes, sender name. Do not add a
  plaintext frame type or log plaintext into the audio path. Modem preamble call sign stays the constant `HUMGRAM`.
- **No external network calls at runtime.** The app must work from a static folder with no internet: no CDNs, no
  web fonts, no telemetry.
- **No new runtime dependencies** unless discussed in an issue first (browser APIs and the vendored ROBUSTO wasm
  are the stack).
- **Do not edit `vendor/robusto/*.wasm`.** They are upstream artifacts; if upstream changes, update the files,
  `vendor/robusto/UPSTREAM.md`, and the sha256 hashes together.
- Accessibility and layout basics stay: keyboard reachable controls, visible focus, `aria-label` on icon buttons,
  ≥ 24 px targets, no horizontal scroll at 375 px, `prefers-reduced-motion` respected.

## Code style

- ES modules, no semicolon-free gimmicks, 2-space indent in JS/HTML/CSS, single quotes in JS.
- Keep `protocol.js` and `crypto.js` pure (no DOM, no engine calls) so they run in Node tests.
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
- A `docs/RESEARCH.md` follow-up: test a PAKE handshake (SPAKE2/J-PAKE) as an optional no-preshared-secret mode.
- Improve Safari voice-note bitrate handling (re-encode via `decodeAudioData` + `MediaRecorder` if needed).
- Waveform preview for incoming voice notes, photo captions, PWA manifest/offline shell.
