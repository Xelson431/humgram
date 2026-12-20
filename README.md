# Humgram

**Sound is the wire.**

Send text, photos and voice notes between two nearby phones — using only sound. No Wi-Fi, no cables, no
accounts, no server. Just speakers, microphones, and a room code that only you and the other phone know.

![Humgram on two phones](docs/screenshots/chat-photo-voice.png)

Humgram is a small chat app that runs in your browser. One phone plays a short, warbling hum; the other phone
listens and turns the hum back into your message. It works when there is no internet at all.

To start, one phone **creates a room** and shows six words — the room code. Type those six words into the other
phone to **join the room**. Everything is **locked with that room code** before it ever reaches the speaker. If
someone in the room records the sound, all they get is noise — nothing to read, nothing to play back. Only the
other phone, using the same room code, can unlock it.

## What you get

- **Text, photos and voice notes.** Type a message, attach a photo, or hold the mic button to record a short note.
  Voice notes play in a small in-page player with a play disc, timecode and seek bar.
- **Easy to start.** One phone creates a room with a made-up six-word code; the other phone types or pastes the
  same six words. There is no password to invent and nothing to sign up for.
- **Works offline.** Two devices in the same room. Nothing touches the internet, and there is no server.
- **Locked by default.** Everything you send — including your name, what type of message it is, and the "Delivered"
  receipt — is scrambled with your room code. Nobody without it can read, fake or replay your messages.
- **A room badge you can compare.** Both phones in the same room show the same four-character badge (for example
  `Room 7F3A`). If they show different badges, they are in different rooms.
- **No install, no sign-up.** It's a web page. Chat history stays on your own device, kept separately for each
  room you've joined.
- **Receipts you can trust.** A message is marked "Delivered" only when the other phone proves it unlocked the
  message.
- **Cancel and retry.** A send you don't want to wait for can be cancelled. A message that got no reply can be
  retried.
- **Self-adjusting speed.** The app starts at a good speed and moves up or down depending on how noisy the room is.
- **A look at the sound.** The dark bar under the header ("air strip") shows the actual hum going out, the receipt
  coming back, or the live microphone level.

## Try it

**No setup: open <https://xelson431.github.io/humgram/> on two phones** (or two browser windows) and go. GitHub
Pages serves it over real HTTPS, so phone microphones work without any certificate warning. Prefer your own copy?
The whole app is this folder:

```bash
cd humgram
npm run serve            # → http://localhost:8080
```

- **On one laptop:** open `http://localhost:8080` in two browser windows side by side. In the first window, click
  **Open room** under **Create a room** — the six-word **room code** is already on screen, and **Copy** puts it on
  the clipboard. In the second window, switch to **Join a room**, paste or type the six words, and click
  **Join room**. Both windows must show the same **room badge** (e.g. `Room 7F3A`). One window's speaker is the
  other window's microphone.
- **On two phones (same Wi-Fi):**

  ```bash
  npm run serve:https    # → prints https://<your-ip>:8123/
  ```

  Phones only allow the microphone on secure (`https://`) pages, so this helper starts a small HTTPS server with
  its own certificate. Open the address on both phones, accept the "not private" warning once
  (iPhone: *Show Details → visit this website*; Android: *Advanced → Proceed*), allow the microphone, and you're in.
  Typing the bare `192.168.x.x:8123` works too — it redirects to HTTPS. Any static HTTPS host works just as well,
  since the whole app is just this folder.

Then, on both phones: tap **Open room** on one phone. On the other, open **Join a room**, type the six words shown
on the first phone, and tap **Join room**. Both phones must show the same room badge. Your name is optional — leave
it blank to appear as Guest, or type up to 24 bytes (about 24 plain letters; accents and emoji count for more).
Hold the phones close in a quiet room.

## How to use it

1. **Say something.** Type in the box and hit Enter, or use the photo button, or tap the mic, talk, then tap the
   square to stop and preview your voice note. You can play, pause, replay and scrub through a voice note before
   or after sending.
2. **Watch the bubble.** A message moves from *Queued* → *Sending…* (with a countdown) → *Waiting for receipt…* →
   *Delivered*. While it is sending or waiting, tap **Cancel** to stop it: the bubble becomes *Not sent —
   cancelled*, and **Retry** sends it again later. If no receipt comes back, Humgram retries automatically, then
   slows down a step and tries again. If it gives up, the bubble says "No reply. Is the other phone on this
   screen? Then Retry." After a second failed send in a row it adds "Still no reply? Reload this page on both
   phones."
3. **Read what arrives.** Messages from the other phone appear on the left. Photos and voice notes can be opened
   right in the chat; voice notes have a play disc, timecode and a seek bar. A longer message shows a
   "Receiving… 2 of 3" placeholder while its pieces arrive, then fills in.
4. **Check the header.** Under the title you'll see the room badge and a line that tells you whether the other
   phone has been heard ("Waiting to hear the other phone." or "Last heard from … 04:10"). If the other phone's
   sound reaches this phone but can't be opened, a banner says "Heard the other phone, can't open its messages —
   different rooms?" Compare the badges on both phones, then use **Change room** to join the right room.
5. **You can change things** in Settings: your name, **Change room**, and **Clear history**. Open **Link speed**
   in Settings to see the current speed and what it means.

## Is it private?

Yes — with one thing to remember: **the room code is the key.** Everything sent over the air is encrypted
(scrambled) before it leaves the speaker, including your name, message sizes and receipts. The modem's own
"calling card" is the same for every device, so the sound doesn't reveal who is talking. Without the room code, a
recording is just noise — not even a powerful AI can turn it back into your message.

- **Six words make a strong key.** Each room code is six words picked at random from a list of 2,048 words — 11
  bits per word, **66 bits** in all. That is far too many possibilities to guess from a recording. Humgram never
  stores the code, never puts it in a link, and keeps it in memory only long enough to turn it into the key and
  the room badge.
- **The room badge is not a secret.** It is a four-character fingerprint (16 bits) that both phones work out from
  the room code so you can compare them by eye. It never decides who can read a message.
- **The code on screen is visible.** While the Create tab shows the room code, or after **Copy** puts it on the
  clipboard, anyone who can see your screen or clipboard can read it. Share it the way you would show a key.

What encryption cannot hide:

- **That a hum happened, when, and roughly how big it was.** A listener can tell "something was sent" and roughly
  "a short text or a bigger photo" — just not what it says.
- **A shared code.** Anyone who has the room code can read and send messages in that room, and can type any name.
  A code you have shared is not private any more; use **Change room** to get a fresh code for new messages.
- **Your own device.** Chat history is saved on the device in plain form so you can scroll back. Anyone using your
  unlocked phone or browser profile can read it.
- **Old recordings.** There is no forward secrecy: if someone learns an old room code later, recordings made with
  it can be decrypted. Changing rooms does not change that for messages already sent.
- **Jamming.** Someone playing loud noise can block messages. That's out of scope — Humgram is meant for quiet
  rooms.

The full details, including the exact encryption used, are in [SECURITY.md](SECURITY.md).

## How fast is it, really?

Sound is not a cable. Small texts take about 2 seconds. Photos and voice notes take longer.

| Speed setting | Best for | 9 KB photo | Short text |
| --- | --- | --- | --- |
| Safe | noisy rooms | ~43 s | ~2.3 s |
| Standard | busy rooms | ~23 s | ~2.3 s |
| **Fast** (start here) | most rooms | ~19 s | ~2.3 s |
| Turbo | quiet rooms | ~13 s | ~2.3 s |
| Ludicrous | very clean, close links | ~10 s | ~2.3 s |

Humgram starts at **Fast**. Two clean sends in a row move it up a step (Turbo, then Ludicrous); a missing receipt
makes it slow down a step and try again (with a short pause before trying to climb again). You can see the current
speed in the chip at the top right — tap it for details. The first phone in the pair also sends the receipt back
and forth, which is already counted in the times above.

## What it can't do (being honest)

- **Distance.** Same room only — an arm's length up to a couple of metres, and the quieter the better. Loud music,
  chatter and big echoey halls make everything slower or stop it.
- **One at a time.** While one phone is humming, it isn't listening. Then it listens for the reply. Two devices
  sending at once just talk over each other and retry.
- **Media is small.** Photos are shrunk to about 420 pixels on the long side (a nice thumbnail). Voice notes are
  capped at 15 seconds. No video, no arbitrary files, no calls.
- **One shared room per room code.** Anyone who has the room code can read and send, and can type any name. It
  doesn't prove *which* person sent a message, only that they knew the room code.
- **Both phones should run the same version.** Names can be up to 24 bytes. A phone on the older 0.1.0 version
  quietly drops names longer than 9 bytes, so keep both phones on 0.2.0 for longer names. Rooms from 0.1.0 aren't
  carried over: after updating, create or join a room. Your old name is kept; old chat history is set aside and
  not shown in any room.
- **Browser support.** Chrome, Edge, Firefox and Safari are supported (phones need the `https://` page). This repo
  was tested automatically in Chromium; real phone-to-phone sound results depend on your devices and room.
- **Changing rooms later** does not protect things recorded before the change.

## How it works (for the curious)

```
phone A:  message → chunked → encrypted → turned into a hum  ~~~~ sound ~~~~▶  phone B
phone B:  hears the hum → decodes it → decrypts → puts the message together → hums a receipt back
```

- **The hum.** It's an *OFDM* signal: hundreds of closely-spaced tones played together in the 300–2700 Hz range
  (about the range of a phone call). The modem is [ROBUSTO](https://github.com/aicodix/robusto), a small
  radio-data modem compiled to WebAssembly. Every chunk gets error-correcting codes, so the receiver can repair a
  lot of damage before it ever needs a resend.
- **The six words.** A room code is six words from the BIP-39 English list (2,048 common words), picked on the
  phone with the browser's secure random source. Each word carries 11 bits, so a code has 66 bits of randomness.
  Capitals, extra spaces, dashes, underscores and commas don't matter; every word must be spelled exactly as in
  the list, and a slipped word is named by its position ("Word 3 isn't a room word.").
- **The lock.** Your room code is stretched into 512 bits with PBKDF2-HMAC-SHA256 (600,000 rounds). The first 256
  bits become the AES-256-GCM key that locks every frame (with a fresh random IV each time). The other 256 bits
  never leave the crypto module: they are hashed twice, with different labels, to make the four-character room
  badge you see and a 16-character room id used only to file this room's history on the phone. The code itself is
  dropped from memory as soon as that's done. The frame's header, your name and the message bytes all sit inside
  the locked part. Receipts are locked the same way. A frame that was tampered with simply doesn't open. (Details:
  [docs/PROTOCOL.md](docs/PROTOCOL.md), [SECURITY.md](SECURITY.md).)
- **The speeds.** Each speed is a different tone pattern and error-correction level: Safe is slow and stubborn,
  Ludicrous is fast and only works on a very clean link. The app picks the frame size and split that will finish
  soonest for each message, and climbs or drops a step based on receipts.
- **The look.** The air strip draws the real shape of the outgoing hum, a receipt pulse, or the microphone level.
  An empty thread shows a still ribbon of the same bars while it waits to hear the other phone.

Want the byte-for-byte details? See [docs/PROTOCOL.md](docs/PROTOCOL.md). Curious where the numbers came from?
See [docs/RESEARCH.md](docs/RESEARCH.md) and [docs/BRAND.md](docs/BRAND.md). The v0.2 design specs are in
[docs/design/rooms-ux.md](docs/design/rooms-ux.md) and [docs/design/taste-pass.md](docs/design/taste-pass.md).

## Screenshots

| Gate | Sending | Desktop |
| --- | --- | --- |
| ![Gate](docs/screenshots/gate.png) | ![Sending](docs/screenshots/chat-sending.png) | ![Desktop](docs/screenshots/desktop.png) |

The gate opens on **Create a room** with a six-word room code and a **Copy** button; **Join a room** takes the same
words on the other phone. While a message is on the air the bubble counts down and offers **Cancel**. On a wide
screen the thread grows to 980 px. More screens: [chat with text, photo and voice note](docs/screenshots/chat-photo-voice.png)
(the voice note uses the in-page player), [text chat](docs/screenshots/chat-text.png),
[photo dialog](docs/screenshots/photo-dialog.png), [voice note preview](docs/screenshots/voice-dialog.png),
[settings](docs/screenshots/settings.png).

## Tests

```bash
npm test        # 46 tests: protocol, crypto, room codes, modem through simulated rooms
```

- **46 Node tests** cover the frame layout, chunk planning, the send/receive state machines, the encryption, the
  room codes, and real modem audio pushed through a simulated room (echoes, clock drift, background noise):
  - `tests/protocol.test.mjs` (21): layout constants, inner-frame round trips and validation, the 24-byte UTF-8
    name limit across planner / frame builder / send job, name cleanup, chunk planning, reassembly, timeouts and
    the speed ladder.
  - `tests/crypto.test.mjs` (9): seal/open round trips, tampering, fresh IVs, receipts, badge and room id derived
    from one 64-byte PBKDF2 output, legacy key parity, and the hashed-code cache cleared by `forgetKeys()`.
  - `tests/rooms.test.mjs` (7): the embedded word list is the BIP-39 English list verbatim, uniform generation,
    and normalisation accept/reject rules with word positions.
  - `tests/modem_loopback.test.mjs` (9): sealed frames through the channel simulator on every tier, including a
    photo-sized payload, a voice note, a 24-byte multi-byte sender name, wrong keys and tampered frames.
- **116 browser checks** drive the real page in headless Chromium (about 2 minutes). Run them by hand — see
  [CONTRIBUTING.md](CONTRIBUTING.md) for the one-line command. They cover the Create and Join tabs, join
  validation, the room badge and presence line, encrypted text/photo/voice arriving from a fake microphone, the
  voice player (play, pause, seek), sending with Cancel and Retry, the no-reply failure ladder, the wrong-room
  banner and Change room, queued sends, per-room history (LRU, legacy migration, storage full), reload, Settings,
  layout at phone and desktop widths, and no console errors.

## Project files

```
index.html            the page: gate (create / join a room), chat, dialogs
style.css             every style; colours and fonts live at the top
js/protocol.js        frame layout, chunk planning, reassembly, send/receive state, speed ladder, name cleanup
js/crypto.js          room code → key + room badge + room id; encrypt/decrypt frames
js/rooms.js           room codes: generate six words, normalise typed input
js/wordlist-bip39.js  the 2,048-word BIP-39 English list (licence: wordlist-bip39.LICENSE)
js/modem.js           ROBUSTO wasm wrapper + call-sign helpers
js/audio.js           microphone, speaker, AudioWorklet tap
js/app.js             the app: UI, air strip, sending/receiving, photos, voice notes, per-room history
assets/brand/         logo, mark, favicon, colours
vendor/robusto/       ROBUSTO modem (WebAssembly) + its licence and provenance
tools/serve_https.mjs tiny HTTPS server for testing on phones
tests/                Node tests, room simulator, browser end-to-end check
docs/                 PROTOCOL.md, RESEARCH.md, BRAND.md, design/, screenshots
```

## Docs

- [SECURITY.md](SECURITY.md) — plain-English privacy summary + the full threat model.
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the bytes on the wire and how a room code becomes a key and badge.
- [docs/RESEARCH.md](docs/RESEARCH.md) — what we read, measured and chose, with sources.
- [docs/BRAND.md](docs/BRAND.md) — name, voice, logo and palette.
- [docs/design/rooms-ux.md](docs/design/rooms-ux.md) — the v0.2 rooms spec: screens, states and exact copy.
- [docs/design/taste-pass.md](docs/design/taste-pass.md) — the v0.2 visual and motion spec.
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to help; [CHANGELOG.md](CHANGELOG.md) — what changed.

## Credits

- Modem: [ROBUSTO](https://github.com/aicodix/robusto) © 2026 Ahmet Inan, 0BSD licence — vendored unmodified
  ([vendor/robusto/UPSTREAM.md](vendor/robusto/UPSTREAM.md)).
- Room-code word list: [BIP-39 English word list](https://github.com/bitcoin/bips/blob/master/bip-0039/english.txt)
  (2,048 words) by Marek Palatinus, Pavol Rusnak, Aaron Voisine and Sean Bowe, MIT licence — embedded unmodified
  ([js/wordlist-bip39.LICENSE](js/wordlist-bip39.LICENSE)).
- Earlier data-over-sound projects worth a look: ggwave, libquiet/quiet-js, sonance, Undertone.
- Humgram app and docs: MIT licence, © 2026 Humgram contributors. See [LICENSE](LICENSE).
