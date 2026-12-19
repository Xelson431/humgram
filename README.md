# Humgram

**Sound is the wire.**

Send text, photos and voice notes between two nearby phones — using only sound. No Wi-Fi, no cables, no
accounts, no server. Just speakers, microphones, and a passphrase that only you and the other phone know.

![Humgram on two phones](docs/screenshots/chat-photo-voice.png)

Humgram is a small chat app that runs in your browser. One phone plays a short, warbling hum; the other phone
listens and turns the hum back into your message. It works when there is no internet at all.

Everything is **locked with a passphrase** before it ever reaches the speaker. If someone in the room records the
sound, all they get is noise — nothing to read, nothing to play back. Only the other phone, using the same
passphrase, can unlock it.

## What you get

- **Text, photos and voice notes.** Type a message, attach a photo, or hold the mic button to record a short note.
- **Works offline.** Two devices in the same room. Nothing touches the internet, and there is no server.
- **Locked by default.** Everything you send — including your name, what type of message it is, and the "Delivered"
  receipt — is scrambled with your passphrase. Nobody without it can read, fake or replay your messages.
- **No install, no sign-up.** It's a web page. Chat history stays on your own device.
- **Receipts you can trust.** A message is marked "Delivered" only when the other phone proves it unlocked the
  message.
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

- **On one laptop:** open `http://localhost:8080` in two browser windows side by side. Use the **same passphrase**
  in both, click **Go on air** in both, and send. One window's speaker is the other window's microphone.
- **On two phones (same Wi-Fi):**

  ```bash
  npm run serve:https    # → prints https://<your-ip>:8123/
  ```

  Phones only allow the microphone on secure (`https://`) pages, so this helper starts a small HTTPS server with
  its own certificate. Open the address on both phones, accept the "not private" warning once
  (iPhone: *Show Details → visit this website*; Android: *Advanced → Proceed*), allow the microphone, and you're in.
  Typing the bare `192.168.x.x:8123` works too — it redirects to HTTPS. Any static HTTPS host works just as well,
  since the whole app is just this folder.

Then, on both phones: pick a **name** (up to 9 characters), type the **same passphrase** on both (at least 8
characters — a few random words is perfect), and tap **Go on air**. Hold the phones close in a quiet room.

## How to use it

1. **Say something.** Type in the box and hit Enter, or use the photo button, or tap the mic, talk, then tap the
   square to stop and preview your voice note.
2. **Watch the bubble.** A message moves from *Queued* → *Sending* → *Awaiting receipt* → *Delivered*. If no
   receipt comes back, Humgram retries automatically, then slows down a step and tries again. If it gives up, tap
   **Retry**.
3. **Read what arrives.** Messages from the other phone appear on the left. Photos and voice notes can be opened
   right in the chat.
4. **You can change things** in Settings: your name, the passphrase, or clear your history.

## Is it private?

Yes — with one thing to remember: **the passphrase is the key.** Everything sent over the air is encrypted
(scrambled) before it leaves the speaker, including your name, message sizes and receipts. The modem's own
"calling card" is the same for every device, so the sound doesn't reveal who is talking. Without the passphrase,
a recording is just noise — not even a powerful AI can turn it back into your message.

What encryption cannot hide:

- **That a hum happened, when, and roughly how big it was.** A listener can tell "something was sent" and roughly
  "a short text or a bigger photo" — just not what it says.
- **A weak passphrase.** A recording plus a guessable passphrase can be cracked offline. Use 4+ random words like
  `amber lantern rusty forty`, and don't reuse a password you care about.
- **Your own device.** Chat history is saved on the device in plain form so you can scroll back. Anyone using your
  unlocked phone or browser profile can read it.
- **Jamming.** Someone playing loud noise can block messages. That's out of scope — Humgram is meant for quiet rooms.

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
- **One shared room per passphrase.** Anyone who has the passphrase can read and send. It doesn't prove *which*
  person sent a message, only that they knew the passphrase.
- **Browser support.** Chrome, Edge, Firefox and Safari are supported (phones need the `https://` page). This repo
  was tested automatically in Chromium; real phone-to-phone sound results depend on your devices and room.
- **Changing the passphrase later** does not protect things recorded before the change.

## How it works (for the curious)

```
phone A:  message → chunked → encrypted → turned into a hum  ~~~~ sound ~~~~▶  phone B
phone B:  hears the hum → decodes it → decrypts → puts the message together → hums a receipt back
```

- **The hum.** It's an *OFDM* signal: hundreds of closely-spaced tones played together in the 300–2700 Hz range
  (about the range of a phone call). The modem is [ROBUSTO](https://github.com/aicodix/robusto), a small
  radio-data modem compiled to WebAssembly. Every chunk gets error-correcting codes, so the receiver can repair a
  lot of damage before it ever needs a resend.
- **The lock.** Your passphrase is stretched into a 256-bit key (PBKDF2-HMAC-SHA256, 600,000 rounds), and every
  frame is locked with AES-256-GCM using a fresh random IV. The frame's header, your name and the message bytes
  all sit inside the locked part. Receipts are locked the same way. A frame that was tampered with simply doesn't
  open. (Details: [docs/PROTOCOL.md](docs/PROTOCOL.md), [SECURITY.md](SECURITY.md).)
- **The speeds.** Each speed is a different tone pattern and error-correction level: Safe is slow and stubborn,
  Ludicrous is fast and only works on a very clean link. The app picks the frame size and split that will finish
  soonest for each message, and climbs or drops a step based on receipts.
- **The look.** The air strip draws the real shape of the outgoing hum, a receipt pulse, or the microphone level.

Want the byte-for-byte details? See [docs/PROTOCOL.md](docs/PROTOCOL.md). Curious where the numbers came from?
See [docs/RESEARCH.md](docs/RESEARCH.md) and [docs/BRAND.md](docs/BRAND.md).

## Screenshots

| Gate | Sending | Desktop |
| --- | --- | --- |
| ![Gate](docs/screenshots/gate.png) | ![Sending](docs/screenshots/chat-sending.png) | ![Desktop](docs/screenshots/desktop.png) |

## Tests

```bash
npm test        # 31 tests: protocol, encryption, modem through simulated rooms
```

- **31 Node tests** cover the frame layout, chunk planning, the send/receive state machines, the encryption
  (including wrong passphrase and tampered frames), and real modem audio pushed through a simulated room
  (echoes, clock drift, background noise).
- **37 browser checks** drive the real page in headless Chrome: encrypted text, a photo and a voice note arriving
  from a fake microphone, recording a voice note, all dialogs, layout at phone and desktop widths, history staying
  put after reload, and no console errors. See [CONTRIBUTING.md](CONTRIBUTING.md) for the one-line command.

## Project files

```
index.html            the page: start screen, chat, dialogs
style.css             every style; colours and fonts live at the top
js/protocol.js        frame layout, chunk planning, reassembly, send/receive state, speed ladder
js/crypto.js          passphrase → key → encrypt/decrypt frames
js/modem.js           ROBUSTO wasm wrapper + call-sign helpers
js/audio.js           microphone, speaker, AudioWorklet tap
js/app.js             the app: UI, air strip, sending/receiving, photos, voice notes, history
assets/brand/         logo, mark, favicon, colours
vendor/robusto/       ROBUSTO modem (WebAssembly) + its licence and provenance
tools/serve_https.mjs tiny HTTPS server for testing on phones
tests/                Node tests, room simulator, browser end-to-end check
docs/                 PROTOCOL.md, RESEARCH.md, BRAND.md, screenshots
```

## Docs

- [SECURITY.md](SECURITY.md) — plain-English privacy summary + the full threat model.
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the bytes on the wire.
- [docs/RESEARCH.md](docs/RESEARCH.md) — what we read, measured and chose, with sources.
- [docs/BRAND.md](docs/BRAND.md) — name, voice, logo and palette.
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to help; [CHANGELOG.md](CHANGELOG.md) — what changed.

## Credits

- Modem: [ROBUSTO](https://github.com/aicodix/robusto) © 2026 Ahmet Inan, 0BSD licence — vendored unmodified
  ([vendor/robusto/UPSTREAM.md](vendor/robusto/UPSTREAM.md)).
- Earlier data-over-sound projects worth a look: ggwave, libquiet/quiet-js, sonance, Undertone.
- Humgram app and docs: MIT licence, © 2026 Humgram contributors. See [LICENSE](LICENSE).
