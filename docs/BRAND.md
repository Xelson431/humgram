# Humgram brand guide

> **Humgram** · *Sound is the wire.*
> Encrypted text, photos and voice notes between nearby devices — carried by sound, sealed with a room code.

## The name

**Hum** (the sound of a live wire, a voice carried low) + **-gram** (telegram, aerogram — a message that travels).
A humgram is a message that hums through the air. The name is short, sayable in one breath, spells like it sounds,
and stays clear of the crowded "-chat / wave / sound" namespace: `humgram` has no npm package, no GitHub
repository, and no software product under that name (checked 2026-12-19; an empty GitHub user account of the same
name exists, so publish under your own account or a different org handle).

Heritage: two tin cans and a taut string. Every visual and every line of copy can point back to that first network.

## Positioning

**For** people who want to send something to the device next to them without trusting a network, an account or a
cloud — demos, classrooms, protests, festivals, air-gapped rooms, or just the joy of it.

**What it is not:** a replacement for Signal or a mesh radio. It is a room-scale, sound-only messenger sealed with
a six-word room code, that you can open in a browser and understand in one screen.

**One-line pitches**

- Sound is the wire.
- Chat over sound. Sealed for the room.
- No Wi-Fi. No cables. No server. Just sound, sealed with a room code.
- Two phones, one hum.

## Voice & tone

Plain-spoken, warm, technically exact. English, sentence case, short sentences. No growth-hack urgency, no
"revolutionary", no magic. Say what a control does ("Open room", "Send voice note", "Change room") and what went
wrong and how to fix it ("Heard the other phone, can't open its messages — different rooms?").

| Do | Don't |
| --- | --- |
| "Sealed with a room code." | "Military-grade encryption." |
| "About 19 s on Fast (up to 4.4 kbps)." | "Blazing fast!" |
| "A listener in the room hears noise." | "Totally undetectable." |
| "Heard the other phone, can't open its messages." | "Decryption failed (error 0x…)." |

Naming in the UI: **Your name** (not call sign or username — "call sign" is kept only for the modem's fixed
preamble `HUMGRAM`), **room code** for the six words (not password or passphrase), **room badge** for the
four-character fingerprint (`Room 7F3A`), **Create a room / Join a room / Open room**, **Change room**,
**receipt** (not delivery confirmation), **air strip** for the oscilloscope. Tiers: Safe, Standard, Fast, Turbo,
Ludicrous — a ladder you can feel, with the self-aware top rung.

## Logo

![Humgram mark](../assets/brand/mark.svg)

The mark is two mint dots — two devices — joined by one phosphor wave on a Signal Ink tile: a taut string that
hums. Files: `assets/brand/mark.svg` (64×64 tile), `assets/brand/logo.svg` (horizontal lockup), `favicon.svg`.
Clear space ≥ one dot diameter on all sides; never rotate, outline, gradient-fill, or put the wave over the dots.
On dark backgrounds the tile may drop its radius and sit directly on the surface, keeping wave and dots unchanged.

## Palette

| Role | Name | Hex |
| --- | --- | --- |
| Ground, tiles, air strip | Signal Ink | `#0c1f18` |
| Wave, live state, keep | Phosphor | `#7df2bd` |
| Primary actions, outgoing bubbles, links | Deep Pine | `#0b5f4a` |
| Page and message ground | Slate Paper | `#e6ede8` |
| Cards, incoming bubbles, dialogs | Surface | `#fbfdfb` |
| Soft label, outgoing secondary | Mint | `#c9f2dc` |
| Progress, "in flight" | Filament | `#ffb84d` |
| Errors, failure ring, stop | Alarm | `#b3362b` |

Contrast: Signal Ink on Slate Paper ≈ 13:1; Pine text on Surface > 7:1; Phosphor on Signal Ink > 9:1; white on
Deep Pine > 7:1. Never put body text in Phosphor on light grounds.

## Typography

No web fonts, because the app must work offline and the repo ships no binaries. The personality comes from
contrast: heavy tight system sans for the wordmark and headings (weight 800, tracking −0.03…−0.045em) against
uppercase monospace for anything a radio would print — sender names, room codes, the room badge, tier chips,
timestamps, status lines, field labels (10–11.5px, letter-spacing 0.08–0.17em). Voice-note duration, byte counts
and kbps are always monospace.

- Sans: `system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`
- Mono: `ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace`

## Signature

The **air strip**: a dark Signal Ink ribbon under the header whose phosphor bars are the actual signal envelope of
transmission, receipt, or live microphone level — the invisible medium, made visible. One memorable element;
everything around it stays quiet: dotted paper background, white/mint bubbles, pill composer, and alarm red kept
for errors, failures and destructive actions.

## What similar projects do (and what we take from them)

Researched 2026-12-19 (sources in [RESEARCH.md](RESEARCH.md)):

- **Offline messengers** — *Briar* (thorny, sturdy, activist-serious), *Bridgefy* (blue bridge metaphor, mass-market),
  *bitchat* (irreverent name, BLE mesh, Signal-style privacy), *Meshtastic* (hardware/radio, technical),
  *LocalSend / PairDrop* (friendly tool aesthetics, teal/green rounded icons). Pattern: one-word nature or
  connectivity metaphor + a plain-utility UI; privacy tools earn trust with calm colours and exact claims, not
  cyber-neon.
- **Data-over-sound projects** — *ggwave* (name from "gg" + wave, wave-bar glyph, README-first), *Quiet* (understated:
  "inaudible near-ultrasonic"), *sonance* ("a way-better ggwave", benchmark tables), *ROBUSTO* (ham-radio
  personality: call signs, names for modes, snake-with-espresso logo), *Undertone* (the low voice that carries;
  editorial-news coverage). Pattern: either wave/bird names or a single evocative noun; almost nobody does a warm,
  human, story-led brand — *Undertone* is the closest and appears only in text demos.
- **Takeaway:** the crowded words are *wave, sonar, chirp, echo, sound, hush, whisper, chat, ping, tone*. The
  differentiator is the tin-can-string story plus plain-utility honesty about what the ciphertext does and doesn't
  hide. Humgram keeps the radio readouts (the room badge, the air strip, the listening state) but the palette is
  cool paper + ink + phosphor, deliberately not the near-black/acid-green "AI tool" template and not the
  warm-cream/serif one.

## Where the brand lives in the repo

- `assets/brand/` — mark, lockup, favicon, `palette.json`.
- `index.html` / `style.css` — tokens as CSS variables (`--ink`, `--pine`, `--phosphor`, …), copy, logo SVG.
- `docs/screenshots/` — captured from the real app by the e2e run.
- `docs/design/` — the v0.2 rooms UX spec and taste/motion spec (normative for v0.2 copy and UI).
- This guide — update it before changing logo, palette, or product name.
