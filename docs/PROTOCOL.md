# Humgram wire protocol v2

## In plain words

A message is split into chunks. Every chunk becomes one fixed-size "frame": a random 12-byte number (the IV),
then the chunk data plus a small header — scrambled with AES-256-GCM using the key that comes from the shared
room code (six words) — and finally a 16-byte tamper check (the tag). The frame fills the modem's capacity exactly,
so its size says nothing extra. Inside the scrambled part are the message type, a message id, the chunk's position
and size, your sender name (the app's optional "Your name"; blank is shown as Guest) and the data. The receiver
unlocks the frame; if the tag does not match (different room code, tampering, damage) the frame is ignored. After a chunk
arrives safely, the receiver sends a tiny locked receipt;
the sender only moves to the next chunk (or calls the message delivered) when that receipt comes back. Receipts
are locked too, so they cannot be forged. The modem itself (ROBUSTO) adds its own error-correcting codes, and its
"call sign" is the same word for everyone (`HUMGRAM`), so the waveform does not leak who you are.

Everything here is implemented in `js/protocol.js`, `js/crypto.js`, `js/rooms.js` and `js/modem.js`, and exercised
by `tests/protocol.test.mjs`, `tests/crypto.test.mjs`, `tests/rooms.test.mjs` and `tests/modem_loopback.test.mjs`.

## Layers

```
application   text (UTF-8) · photo (JPEG bytes) · voice note (format byte + container bytes) · receipt
              │
message       inner frame: header(18) + name + chunk + padding, chunked per tier, stop-and-wait + receipt,
              adaptive five-tier link with step-down cooldown
              │  AES-256-GCM seal (random 96-bit IV, 128-bit tag, AAD = "humgram/v2:<capacity>")
wire          exactly `capacity` bytes = iv(12) ‖ ciphertext ‖ tag(16)
              │
modem         ROBUSTO frame (300–2700 Hz OFDM, 4–256 payload symbols, mode = modulation/code-rate index)
```

## Modem layer

ROBUSTO (vendored wasm, 0BSD) sends real audio at 44.1 or 48 kHz. Each frame is
`leading noise (1 symbol) + sync (2 symbols) + preamble (1 symbol, fixed call sign "HUMGRAM" + mode byte) +
payload symbols + guard`. One symbol + guard = `41/300 s` (≈ 136.7 ms), so a payload of `S` symbols takes
`(S + 4) × 41/300 s` on air. Tone spacing 7.5 Hz, 320 tones centred at 1500 Hz, band 300–2700 Hz.

`mode = (log2(S / 2) << 5) | idx`, where `S ∈ {4, 8, 16, 32, 64, 128, 256}` (5 bits) and `idx` indexes ROBUSTO's
efficiency table (`payload bytes per symbol = pps`).

| Tier | `idx` | ROBUSTO mode | `pps` | Peak incl. receipts |
| --- | --- | --- | --- | --- |
| Safe | 4 | QPSK 8/16 | 32 | 1.8 kbps |
| Standard | 10 | QAM16 8/16 | 64 | 3.6 kbps |
| **Fast** (start) | 12 | QAM16 10/16 | 80 | 4.4 kbps |
| Turbo | 17 | QAM64 11/16 | 132 | 7.3 kbps |
| Ludicrous | 19 | QAM64 13/16 | 156 | 8.7 kbps |

Modem frame capacity = `S × pps` bytes. The modem pads short encoder input with zeros; Humgram always fills the
full capacity with a sealed wire frame (so the modem's zero padding never appears).

## Inner frame (after decryption)

Plaintext length is `ctLen = capacity − 28`.

| Offset | Size | Field |
| --- | --- | --- |
| 0–1 | 2 | magic `"HG"` (`0x48 0x47`) |
| 2 | 1 | version `2` |
| 3 | 1 | type: `1` text, `2` photo, `3` receipt, `4` voice |
| 4–7 | 4 | message id (`uint32` LE, random) |
| 8–9 | 2 | chunk index (receipt: next expected chunk index) |
| 10–11 | 2 | chunk count (receipt: 0) |
| 12–13 | 2 | chunk length in bytes — data only, no name (receipt: 0) |
| 14–15 | 2 | total message data bytes (receipt: 0) |
| 16 | 1 | sender-name length `n` (0–24 UTF-8 bytes; receipt: 0) |
| 17 | 1 | flags, reserved 0 |
| 18…18+n | n | sender name (UTF-8, ≤ 24 bytes; the optional "Your name", blank = Guest; receipt: none) |
| 18+n… | chunk length | chunk data (receipt: none) |
| rest | — | zero padding up to `ctLen` |

Receipts are an 18-byte header in a 20-byte plaintext slot (48-byte modem capacity − 28). Validation is strict:
magic/version/type, `n ≤ 24`, `chunkIdx < chunkCount`, `chunkLen ≤ totalLen`, `chunkLen ≤ available`, no empty chunk
in a multi-chunk message, receipts carry no name/data. Anything else returns `null`.

The sender name is the app's optional "Your name" field: display-side code strips Unicode Cc/Cf control and format
characters and trims the ends (`cleanDisplayName`), then sends UTF-8 bytes. A blank name is sent as `Guest` (`n = 5`), and a
received empty name is also shown as "Guest". Every planner and frame builder counts the UTF-8 **byte** length, not the JavaScript UTF-16
`.length` (an emoji is 4 bytes but 2 code units).

Why the sender name repeats in every chunk: a receiver can display it as soon as any chunk arrives (and a restarted
transfer picks it up from chunk 0), at a cost of ≤ 24 bytes per frame.

**Compatibility.** Older v2 builds capped the sender name at 9 bytes; they reject (silently drop) any frame whose
`n` exceeds 9, so a 10–24-byte name cannot be opened by them. Run the same version on both phones; if one phone
cannot open the other's messages, update or reload both. Names of ≤ 9 bytes still interoperate in both directions.

## Media payloads

- **Text** — UTF-8 bytes, max 65,000 B.
- **Photo** — JPEG bytes produced by the page canvas (`image/jpeg`).
- **Voice** — `[format(1 byte)][container bytes]`: `1` audio/webm, `2` audio/mp4, `3` audio/ogg, `4` audio/wav.
  Format is chosen from the `MediaRecorder` MIME at record time.
- **Receipt** — no payload (see above).

`totalLen` is a `uint16`, so a message is capped at 65,000 bytes.

## Room codes & key derivation

A room code is a passphrase: six words from the BIP-39 English list (2,048 words, embedded verbatim in
`js/wordlist-bip39.js`, MIT — see `js/wordlist-bip39.LICENSE`), lowercase, joined by single spaces.

| Step | Rule |
| --- | --- |
| Generate | Six `uint16` values from `crypto.getRandomValues`; word = `WORDLIST[v % 2048]`. 65,536 = 2,048 × 32, so `% 2048` is exactly uniform (no rejection step). Entropy: 6 × 11 = **66 bits**. |
| Normalise | Split on runs of whitespace, `-`, en dash, em dash, `_` or `,`; require exactly 6 tokens; each token must be ASCII letters only (`^[A-Za-z]+$`, checked before lowercasing so Unicode folding cannot map look-alikes such as U+212A onto a list word), lowercased, and an exact list word (no prefix or fuzzy matching). Only the canonical string — lowercase words, single spaces — is passed to the KDF. |
| Derive | One `PBKDF2-HMAC-SHA256(code, salt="humgram/v2 passphrase", 600,000 iterations)` with `deriveBits(512)` → 64 bytes. |
| Split | `key = AES-256-GCM(bytes[0..31])` (non-extractable; the 64-byte buffer is zeroed right after import); `tail = bytes[32..63]` is never exposed. |
| Badge | `badge = hex(SHA-256("humgram/v2 room badge" ‖ tail))[0..3]` — 4 hex chars, shown uppercase in the UI (`Room 7F3A`). |
| Room id | `roomId = hex(SHA-256("humgram/v2 room id" ‖ tail))[0..15]` — 16 hex chars, used only as the `localStorage` bucket key. |
| Cache | Default-iteration results are kept in memory under `hex(SHA-256("humgram/v2 cache key" ‖ UTF-8(code)))` (full 64-hex digest), never under the code; `forgetKeys()` clears the cache and in-flight derivations. |
| Legacy parity | `deriveKey(passphrase)` (≥ 8 characters) returns the same `bytes[0..31]` AES key as before: the first 32 bytes of a 64-byte PBKDF2 output equal a 32-byte derivation with the same salt and iteration count. |

Six words carry 66 bits: one word (11 bits, a factor of 2,048) more than a five-word 55-bit code, at the same
typing cost. The distinct hash prefixes keep the badge, the room id and the cache key independent of each other,
and none of them uses AES key material. Why 66 bits and which word list, see [RESEARCH.md](RESEARCH.md).

## Chunk planning

Frame overhead per chunk = `28 (wire) + 18 (header) + 1 (name length) + nameLen` = `47 + nameLen` bytes,
where `nameLen` is the sender name's UTF-8 byte length (≤ 24).
For a tier `pps`, total length `T`, name length `n` bytes:

1. For every allowed symbol count `S` (4…256): `cap = S·pps − 47 − n`. `count = max(1, ceil(T / cap))`.
   Chunks 0…count−2 carry `cap` bytes in `S`-symbol frames; the last carries `T − (count−1)·cap` bytes in the
   smallest frame that fits it.
2. Score = `(count−1)·(frameDuration(S) + 1.25 s) + frameDuration(S_last) + 1.25 s` (1.25 s = receipt airtime +
   turnaround). Pick the cheapest score, ties to the smaller `S`.
3. Emit chunks with offset/length/symbols/mode/capacity/ctLen. Fully-packed chunks fill their frame exactly.

Example (name length 7 bytes): a 60-byte text on Fast is one 4-symbol frame (1.09 s + receipt ≈ 2.3 s). 9 KB on Fast is
one 128-symbol frame (18.0 s + receipt ≈ 19.3 s); on Turbo two frames, 64 + 8 symbols (≈ 13.4 s); on Ludicrous one
64-symbol frame (≈ 10.5 s).

## Wire frame & sealing

```
wire(capacity) = iv(12) ‖ AES-256-GCM( key, iv, plaintext = inner(ctLen), aad = "humgram/v2:" + capacity )
ctLen = capacity − 28 ; tag = 16 bytes appended by WebCrypto
```

- `key = bytes[0..31]` of the one PBKDF2-HMAC-SHA256 derivation over the canonical room code (or passphrase),
  imported as AES-256-GCM (non-extractable) — see "Room codes & key derivation" above.
- `iv` = 12 random bytes from `crypto.getRandomValues` for every frame.
- Decryption failure (bad tag, wrong length, wrong key, tamper) → `null` → frame ignored; the UI notes that a
  frame was heard but not opened (throttled wrong-room banner, never "wrong key").

## Message flow

Stop-and-wait with cumulative receipts:

```
sender                                   receiver
  │ chunk i (sealed inner frame)            │
  ├────────────────────────────────────────▶│ decode modem frame → open → parseInner
  │                                         │ Reassembler.add(chunk) → ackNext
  │        sealed receipt(msgId, ackNext)   │
  │◀────────────────────────────────────────┤ play receipt (4 symbols, QPSK 3/16)
  │ ackNext == i+1 → next chunk             │
  │ no receipt within 2.6 s → retry         │
```

- `Reassembler` keeps per-message chunk arrays (max 16 live transfers). Chunk 0 starts (or restarts) a transfer;
  a restart with different `chunkCount`/`totalLen`/`type` discards the old partial. Out-of-order chunks are stored;
  `next` advances through the contiguous prefix and is what receipts carry. Completed messages are remembered (256)
  so duplicate frames are re-receipted without being delivered twice. Chunks are assembled by index; sum of chunk
  lengths must equal `totalLen`.
- **Sender state machine** (`OutgoingJob`): chunk 0…count−1. On receipt `nextExpected ≥ count` → delivered;
  `nextExpected == chunkIdx+1` → advance and reset attempt count; `nextExpected == 0` while on a later chunk →
  receiver lost the start, restart from chunk 0 at the same tier; any other receipt → keep waiting.
- **Timeout** (`RECEIPT_TIMEOUT_MS = 2600` measured from playback end): attempts 1→2 resend same chunk; a second
  timeout at any tier above 0 steps the tier down, re-plans the message for the slower tier and restarts at chunk 0
  (attempts reset). At the Safe tier 4 attempts are allowed before the message is marked failed and can be retried
  from the bubble.
- **Link ladder** (`LinkTier`): starts Fast (tier 2). Clean deliveries (no timeout, no restart) twice in a row
  promote one tier. `onDegraded(tier)` sets `cooldown = 4` clean deliveries before promotion resumes, so a noisy
  link does not repeatedly probe a tier that just failed. State `{tier, streak, cooldown}` persists in localStorage.
- **Half-duplex collision rule:** while waiting for a receipt, if a peer's data frame arrives, the station first
  answers it with its own receipt, then resends its pending chunk. Microphones are muted while a station plays
  (including its own receipts), and a station ignores data frames whose `msgId` belongs to its own outgoing messages
  (own echo). The fixed modem preamble call sign means self/other is decided by message id, not by call sign.

## What changed

**v0.1 prototype → v0.2 (Rooms & Taste, 0.2.0).** The v2 wire format is unchanged: same 18-byte inner header, same
`iv(12) ‖ ciphertext ‖ tag(16)` frame, same AAD, same `"humgram/v2 …"` domain strings. The one wire-visible change
is the sender-name field, which now allows 0–24 UTF-8 bytes instead of 0–9 (header byte 16 already carried the
length; `NAME_MAX` 9 → 24). Frames from 0.2.0 with a name of 9 bytes or fewer still open on 0.1.0, and 0.1.0
frames still open on 0.2.0; 0.1.0 silently drops frames whose name length exceeds 9. Storage is now per room in
`humgram.v2.rooms`, keyed by the 16-hex roomId; the passphrase field, `sessionStorage` and the legacy
`humgram.v2.callSign` / `humgram.v2.history` keys are gone (migrated once on load — see [SECURITY.md](../SECURITY.md)).
The KDF gained the badge/roomId split from the same PBKDF2 output; keys for an identical input string are
unchanged.

**v1 → v2 (0.1.0).** v1 (`wavechat.v1.*`, plaintext JSON text frames in a 16-byte header) was a scratch prototype:
no encryption, 2 KB chunks per tier, four tiers, no media besides photos. v2 bumps the inner version to 2 and the
storage namespace to `humgram.v2.*` (no migration from the prototype).
