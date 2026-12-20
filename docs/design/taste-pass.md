# Humgram v0.2 — Taste & motion pass (T1.2)

Tokens, motion and T0.5's flagged surfaces; flow, labels and IA are T1.1's (`rooms-ux.md`), strings marked
**[T1.1]**. No rebrand. Refs = `e270b9d` (style.css / js/app.js / index.html).

## a) Audit verdict (T0.5)

| # | Verdict | Action |
|---|---|---|
| 1 | Agree | Native chrome (style.css:483): `0:00 / 0:00`, kebab, volume → `.player` (d). |
| 2 | Agree | Meta 10.5 px, `.8` alpha, no separator → `status · time`, 11.5 px, solid ink, mint icon only. |
| 3 | Agree, corrected | Cut the second sonar art (index.html:103–108); ribbon + mono waiting line, top-anchored; toast under header. |
| 4 | Agree | T1.1 layout; one filled Save, destructive as quiet text row. |
| 5 | Agree | Un-box Sound link; `<details>` summary keeps `Fast — 4.4 kbps`. |
| 6 | Agree | style.css:321 truncates mid-word → short labels (≤ 24 chars) + wrap net. |
| 7 | Decided | Wider thread 980 px, no rail (T1.1 already owns badge, presence, link facts). CSS-only. |
| 8 | Agree | Keep hero; cut 3-ring sonar; steps → quiet `<details>`; one-sentence hint. |
| 9 | Agree | `--ink-3 #56736a` = 4.35:1 on Paper → `#44605a`. Bold mono only for call signs, air label. |
| 10 | Agree | Disabled `opacity:.35` = 1.8:1 ghost → outlined quiet circle vs filled pine disc. |
| 11 | Agree | Keep telemetry; no image letterbox ground; one `.dialog__title` (20px/800). |
| 12 | Agree | See (h). |

## b) Tokens

**Colour** — same hue family, no new hues (computed WCAG):

| Token | Change | Ratios |
|---|---|---|
| `--ink-3` | `#56736a` → `#44605a` | 5.75 Paper, 6.70 Surface, 5.60 gate mint-paper (was 4.35 / 5.07) |
| `--line-strong` new | `#7a978d` | 3.09 Surface; borders of `.input`, `.btn--ghost`, `.chip` (was 1.47) |
| `--track-dark` new | `#72b2a1` | 3.1 on Pine (outgoing seek track) |
| Delivered | text `--pine-ink`, icon `--mint` | 6.8–7.4 (was 5.3) |
| Outgoing time | `rgba(240,255,247,.86)` | 5.1–6.0 on the bubble gradient |
| Failed text | `#ffd9d4` | 5.86 on Pine |
| Placeholder | `--ink-3`, opacity 1 | 6.70 (was 3.09) |
| Danger | `--red` + white; text `--red` | 6.04 / 5.90; hover `#98291f` 7.86 |

**Type** (system sans + mono only):

| Token | Value | Use |
|---|---|---|
| `--fs-display` | `clamp(44px, 11vw, 60px)`/0.92/800/−0.045em | gate H1 |
| `--fs-title` | 20px/1.2/800/−0.02em | all dialog titles, empty title (brand 19px) |
| `--fs-lead` | 17px/1.45/400 | gate lede, inputs |
| `--fs-body` | 15.5px/1.42/400 | bubbles |
| `--fs-tc` | 12px/1/600, `tabular-nums` | timecode, countdowns |
| `--fs-small` | 13px/1.45/400 | hints, steps, toast, telemetry, Sound-link body |
| `--fs-mono` | 11.5px: 500 meta / 600 status·controls / 700 labels, uppercase ls .1em | timestamps, status, chip, labels |
| `--fs-mono-sm` | 10.5px/700/ls .14em uppercase | air label, sender, voice label |

**Space** 4·8·12·16·20·24·32; bubble padding `9px 12px 7px`.
**Radius** bubble 18, tail 6, input 15, button 14, pill 999, dialog 24 px. **Shadow** `--shadow-1:
0 1px 1px rgba(12,31,24,.09)`; `--shadow-2: 0 8px 24px -14px rgba(12,31,24,.35)`; `--shadow-3: 0 24px 60px -24px
rgba(8,22,17,.55)`; toast `0 12px 32px -12px rgba(12,31,24,.5)`. **Focus** all controls: `outline: 2px solid
var(--pine); outline-offset: 2px`; `--phosphor` on dark grounds. No translucent 3 px rings.

## c) Motion (apple-design: press feedback, critically damped, interruptible)

```css
:root{
  --ease-out: cubic-bezier(.22,1,.36,1); --ease-in: cubic-bezier(.4,0,1,1);
  /* critically damped, response .35 s, .42 s — default spring, no overshoot */
  --spring-settle: linear(0,.082,.244,.415,.565,.685,.777,.845,.894,.929,.953,.97,.981,.989,.994,.998,1);
  /* damping .72, response .32 s, .5 s — 3.7 % overshoot, tap release only */
  --spring-tap: linear(0,.139,.405,.659,.847,.962,1.018,1.037,1.036,1.027,1.017,1.008,1.003,1,.999,.999,1);
  --dur-press:90ms; --dur-fast:140ms; --dur-enter:320ms; --dur-exit:180ms;
}
```
`linear()` needs Chrome 113+/Safari 17.2+/FF 112+: declare `--ease-out` first, override inside
`@supports (transition-timing-function: linear(0,1))`.

- **Dialogs.** Enter `opacity 180ms var(--ease-out), transform 320ms var(--spring-settle)` from
  `translateY(14px) scale(.96)` via `@starting-style`; backdrop `rgba(8,22,17,.55)` + `blur(3px)`, 220 ms. Exit (native
  `<dialog>` cannot do it in plain CSS): helper `closeDialog(d)` — `d.animate([{opacity:1,transform:'none'},{opacity:0,
  transform:'translateY(6px) scale(.97)'}],{duration:180,easing:'cubic-bezier(.4,0,1,1)'})`, `.close()` on `finished`
  (guard `d.dataset.closing`; no `Element.animate` → close at once); `[data-closing]::backdrop{opacity:0}`.
- **Toast.** `.is-on` instead of `hidden`: in `opacity 160ms --ease-out, transform 280ms --spring-settle` from
  `translateY(-8px) scale(.98)` (`@starting-style`); out 140 ms `--ease-in`, `visibility 0s 140ms`.
- **Press.** Buttons: `:active{transform:scale(.96)}` (`.send-btn`, `.rec-stop` `.92`), 90 ms down; base
  `transition: transform 260ms var(--spring-tap), background 140ms var(--ease-out)`. Drop `translateY(1px)`.
- **Bubbles.** New `.msg`: `msg-in 240ms var(--spring-settle)` from `opacity:0; translateY(6px)`. Status swap 140 ms
  crossfade; `.bubble__meta{min-height:18px}`. Pills `scale(.94)→1`, 220 ms.
- **Failed / cancelled.** Failed: ring fades 160 ms, status `#ffd9d4`, Retry pill; no shake, no flash. Cancelled: no
  ring, status `rgba(240,255,247,.86)` 600, Retry pill. Delivered: check icon `scale(.6)→1`, 200 ms.
- **Air strip.** `.air__bar`: `transform-origin:left; transform:scaleX(var(--p)); transition:transform 120ms linear`
  (clears the motion-lint FAIL at style.css:394). Quiet: JS pushes 0 when nothing plays and mic peak < 0.03.
- **Instant:** typing, autosize, send enable, focus rings, tab switch, play/pause glyph, seek, Cancel, scrolling.
- **Reduced motion:** opacity crossfades ≤ 120 ms only, no transforms, dialogs/toasts close instantly, spinner and
  strip static. **Reduced transparency:** solid backdrop `rgba(8,22,17,.72)`, no blur; `.topbar` solid Surface.
  **Contrast more:** `--line-strong: var(--ink-2)`.

## d) Components

**Voice player `.player`** — replaces `controls` in `buildVoiceElement` and the voice dialog:

```html
<div class="player" data-dir="out|in">
  <audio preload="metadata" hidden></audio>
  <button class="player__play" type="button" aria-label="Play voice note"></button>
  <div class="player__main">
    <span class="player__time" aria-hidden="true">0:00 <i>/</i> 0:12</span>
    <input class="player__seek" type="range" min="0" max="12" step="0.1" value="0" aria-label="Seek voice note">
  </div>
</div>
```
Grid `44px 1fr`, gap 8px, `min-width:216px`; voice bubble `max-width:300px`. 44×44 play disc: incoming `--pine`
fill, `--pine-ink` icon; outgoing `--phosphor` fill, `--ink` icon; glyphs triangle / pause / replay. Timecode
`--fs-tc`: incoming `--ink` (16.8), outgoing `--pine-ink` (6.8–7.4); `/` at .55. Total = `audio.duration` if finite,
else `msg.duration` (outgoing), else `–:––` (incoming until `loadedmetadata`). Seek = native `<input type=range>`,
`appearance:none`, 22px hit area, 4px track `linear-gradient(90deg, fill var(--p), track var(--p))`, 12px thumb.
Incoming fill/thumb `--pine`, track `--line-strong`; outgoing `--phosphor` on `--track-dark`. JS sets `--p`,
timecode and `aria-valuetext="0:07 of 0:12"` on `input` and rAF while playing; one `playingAudio` pauses any other
note; `ended` → replay icon, bar stays 100 %. No kebab, no volume. Dialog variant: same component on Surface, full
width. `.voice__label` 11px mono 700 ls .1em above (`Voice note · 0:12`), mint outgoing / pine incoming.

**Bubble meta.** One flex line, `gap:0 6px`, `flex-wrap:wrap` only with Cancel, `--fs-mono` 11.5px:
`[icon] Delivered · 04:10 AM`. Outgoing: status 600 `--pine-ink` (icon: mint delivered, `#ffd9d4` failed, white .7
pending), `·` at .55, time 500 .86. Incoming: time 500 `--ink-3` (6.70). Sender stays 10.5px/700 pine. Retry pill:
`--pine-ink` fill, `--pine-deep` text (9.9), 32px, radius 999px, 12.5px/700. Cancel pill [T1.1]: 28px,
`rgba(240,255,247,.14)` fill, 1px .36 border, `--pine-ink` 11.5px mono 600.

**Listening state.** Swap `.empty__art` for `<div class="empty__ribbon" aria-hidden="true"></div>`. `.empty`:
stretch, `text-align:left`, padding `18px 4px 8px`. `.empty__ribbon`: 44px, radius 12px, `#10261f→#0c1f18`;
`::before` bars `repeating-linear-gradient(90deg, rgba(125,242,189,.5) 0 2px, transparent 2px 7px)` inset 8px 10px,
`mask-image: radial-gradient(60% 120% at 38% 50%, #000 20%, transparent 72%)`; `::after` 1px baseline
`rgba(125,242,189,.35)`; static. Below: `.empty__wait` 11.5px mono 600 ls .14em uppercase `--ink-3` **[T1.1]**,
then T1.1's hint.

**Toast.** Move `#toast` into `.topbar` (`.topbar{position:relative}`): `position:absolute; top:calc(100% + 8px);
left:12px; right:12px; margin-inline:auto; max-width:520px; z-index:3; padding:10px 14px; border-radius:14px;
background:var(--ink); color:#f2fbf6` (16.3); 13px/1.4, left-aligned, `pointer-events:none`. Validation inside
modals is inline (T1.1); dialogs close before any `toast()`.

**Settings.** Dialog 460px, `max-height:min(88dvh,720px)`, body scrolls, padding 20px, gap 20px, sections split by
1px `--line-soft`, no boxes. Labels 10.5px mono 700 ls .12em `--ink-3`. Save = `.btn--primary`, full width, 50px,
radius 14px, sticky bottom on overflow. `Change room` ghost 44px. `Clear history` own row after a hairline,
`.btn--danger-quiet`: transparent, `--red` 13.5px/600, 44px, border `rgba(179,54,43,.35)`; confirm = solid `--red`
+ white. `<details class="disclosure">`: `summary` no marker, 44px, flex space-between, 12.5px/600 `--ink-2`, 16px
chevron rotates 90° (180 ms `--ease-out`); body `--fs-small --ink-3`, no card. About line 11px mono 500 `--ink-3`
(6.70).

**Send button.** Active: 44px disc, `--pine`, `--pine-ink` icon, hover `--pine-deep`, press `scale(.92)`. Disabled:
transparent, `1.5px solid var(--line)`, icon `--ink-3` at .5, `cursor:default`. 140 ms colour swap.

**Status.** 11.5px mono 500 `--ink-3` (6.70); dot `align-self:flex-start; margin-top:.42em`;
`#status-text{white-space:normal; overflow-wrap:break-word; min-width:0}`; labels ≤ 24 chars fit 375 px.

## e) Desktop — wider thread

**375** full-bleed (`max-width:720px`); **768** framed card `min(720px,100%)` (≥ 760×640); **≥ 1080** wide thread;
**1280** shows the 980 px card. Gate stays `max-width:440px` always.

```css
@media (min-width:1080px){
  .app{max-width:980px} .topbar{padding:12px 20px} .messages{padding:18px 20px 8px}
  .bubble{max-width:min(72%,620px)} .bubble__img{max-height:380px}
  .composer{padding:8px 20px 16px} .air{height:76px} .empty{padding-top:24px}
}
```

## f) Gate polish (T1.1 structure, no flow change)

- **Rings out** (style.css:87–104). `.gate::before` = static corner strip bleeding off top-right: `top:0; right:0;
  width:172px; height:40px; border:0; border-radius:0 0 0 16px; background:linear-gradient(90deg,#163f32,#0c1f18)`;
  `.gate::after` bars `inset:10px 12px 10px 10px; background:repeating-linear-gradient(90deg, rgba(125,242,189,.5)
  0 2px, transparent 2px 6px); mask-image:linear-gradient(90deg, transparent, #000 35%)`. Both `pointer-events:none;
  z-index:0`; `.gate__inner{z-index:1}`. Static, both tabs.
- Keep mark 52px, display H1, left alignment, mint ground. `.gate` padding `clamp(20px,5.5vw,44px)`; title margin
  `20px 0 10px`; lede margin-bottom 24px; CTA 56px, radius 16px, 17px/700.
  `@media (max-height:700px){.gate__title{font-size:44px}.gate__lede{margin-bottom:20px}}`.
- Tabs [T1.1]: track `rgba(12,31,24,.055)`, padding 3px, radius 14px; selected Surface + `--shadow-1`, `--ink` 600.
- **How it works** `<details class="how">`: summary 13.5px/600 `--pine` (6.42) + 16px chevron; list 13px/1.55
  `--ink-2` (8.1), gap 10px; `.step-n` 20px, `rgba(11,95,74,.12)`, 10.5px mono 700 pine. Hint: one sentence, no
  "(AES-256-GCM)".
- **Photo/voice dialogs:** `.dialog__img{background:transparent; border:0; display:block; width:100%;
  max-height:min(46dvh,320px); object-fit:contain; border-radius:14px}`. Telemetry 13px mono 500/1.45 `--ink-3`.
  Actions gap 8px, Cancel ghost left, primary right.

## g) Before → after

| # | Before | After |
|---|---|---|
| 1 | `--ink-3:#56736a` (4.35 Paper) | `#44605a` (5.75 / 6.70); placeholders `color:var(--ink-3); opacity:1` |
| 2 | borders `--line` (1.47:1) | `border-color:var(--line-strong)` on `.input`, `.btn--ghost`, `.chip` |
| 3 | `<audio controls>` | `.player`: 44px play, 12px timecode, 4px range seek, no kebab/volume |
| 4 | `Sending 1/1 04:10 AM`, .8 alpha | `Delivered · 04:10 AM`, 11.5px, status 600 `--pine-ink`, dot .55, time .86 |
| 5 | `.empty__art` sonar, centred | `.empty__ribbon` + `.empty__wait`, top-anchored, left |
| 6 | `.toast{position:fixed; bottom:94px}` | in `.topbar`: `position:absolute; top:calc(100% + 8px); left:12px; right:12px; max-width:520px; margin-inline:auto` |
| 7 | `.send-btn:disabled{opacity:.35}` | disabled outlined circle; active pine disc; `:active{scale(.92)}` |
| 8 | `#status-text{…nowrap; text-overflow:ellipsis}` | `white-space:normal; overflow-wrap:break-word`; short labels |
| 9 | `.dialog__img{background:var(--paper); border:1px solid var(--line-soft)}` | transparent, no border; one `.dialog__title{font:800 20px/1.2 var(--font-sans); letter-spacing:-.02em}` |
| 10 | `Apply` + `Save` + red `Clear history` | one full-width Save; Change room ghost; Clear history quiet row after hairline; Sound link `<details>` |
| 11 | `.app{max-width:720px}`; `.air__bar{transition:width}` | 980px ≥ 1080px, bubbles `min(72%,620px)`; `transform:scaleX(var(--p))` |
| 12 | gate rings; `outline:3px solid rgba(11,95,74,.45)` | corner ribbon (f); `outline:2px solid var(--pine); outline-offset:2px` |

## h) Do-not-change

Mark (two dots + phosphor wave on ink, rx 17); palette hue family and token names; system sans/mono, no web fonts;
gate H1 weight 800 and left alignment; air strip (ink ribbon, phosphor bars, amber progress, HUD); dotted-paper
thread, mint radial ground; bubble radii 18/6, white incoming / pine-mint outgoing; composer pill; telemetry
sentence; emoji-free sentence-case wording ("On air", "Voice note").

## i) Verification (T2.4)

1. **Headless-safe, run now:** `node ~/.agents/skills/design-taste-frontend/scripts/motion-lint.mjs style.css js/app.js`
   → exit 0, **0 FAIL** (baseline: `.air__bar { transition: width }`).
2. **Optional gate** (headless Chrome): `node ~/.agents/skills/design-taste-frontend/scripts/gate.mjs http://127.0.0.1:8080/ --kind product`
   — triage marketing-only FAILs; fix contrast, motion or overflow findings.
3. Accessibility and behaviour are covered by the repo e2e suite (`tests/e2e/browser_check.mjs`, 116 checks):
   visible focus rings, named buttons/tabs, choose-and-open gate flows, Esc closes dialogs and returns focus,
   keyboard-playable seek (`input[type=range]`, ArrowRight updates `currentTime`/`aria-valuetext`), no native
   `audio[controls]`, no horizontal overflow at 375/390/1280, no mid-word ellipsis, plus the 375×667 gate fit.
   `prefers-reduced-motion`, `prefers-reduced-transparency` and `prefers-contrast: more` rules are in CSS but
   **not** exercised by an automated test (manual emulation only); the contrast ratios in (b) were computed, not
   measured by axe (axe-core is not installed here).
4. `npm run e2e` green with refreshed screenshots.
5. Screenshots (tests/e2e/out, curated into docs/screenshots): 375×667 gate Create/Join/error, 390×844 chat states
   (text, photo, voice player, sending, settings, dialogs, toast), 1280×860 desktop; the 768×1024 frame was
   checked manually during T2.4, not captured automatically.
6. **Pass:** (1) and (4) exit 0, ratios from (b) met, keyboard-playable player, no mid-word ellipsis, no native
   audio chrome, no gate rings, no letterbox strips.
