# Humgram v0.2 — Rooms UX spec (T1.1)

Normative for T2.3–T2.5; follows `WAVE0.md`. Quoted strings are final; §4 is the deck.

## 1. Screen-by-screen

### Gate — shared shell
Order: mark → H1 → lede → name → tabs → active panel → mic-error slot → `<details>` "How it works" (closed); left-aligned; strings §4. Fits 375×667 default Create unscrolled; else scrolls.

- Tabs: `tablist` `aria-label="Room"`; "Create a room" (default) / "Join a room"; roving `tabindex`, ←/→/Home/End; `tabpanel`s, inactive `hidden`; switching keeps values, clears errors.
- Name: placeholder "Guest", no `maxlength`; trim, strip Cc/Cf, ≤24 UTF-8 bytes; too long blocks the mic prompt; error under field (`role="alert"`, `aria-invalid`).
- Busy: CTA `aria-disabled`/`aria-busy` + spinner; others `disabled`; focus stays CTA. Failure: values kept, error under CTA (`role="alert"`). Enter submits; success focuses `#chat-title` (`tabindex="-1"`).
- Removed: eyebrow, passphrase, custom secret, visible steps, generated names.

### Create a room (default)
label "Room code" → code (6 lowercase BIP39 words, mono 26–32px, wraps between words, `user-select:all`) → hint → Copy, Share → CTA → mic slot; §4. Generated once per gate entry, dropped after derivation. Copy: "Copied" 2 s + live; failure selects + toasts. Share: `navigator.share` only, no URL, AbortError silent. ≥44px.

### Join a room
label "Room code" → textarea 2 rows, mono 17px, placeholder "Type the 6 words", `enterkeyhint="go"`, no autocorrect/capitalize/spellcheck; Enter submits → hint → error → CTA → mic slot.

- Submit only: lowercase; separators (spaces, dashes, underscores, commas) → one space; trim. ≠6 tokens → "Enter all 6 words." (caret end). First non-list token → "Word N isn't a room word." (1-based, select it). Exact words. Errors `role="alert"`, `aria-invalid`, clear on edit. Any valid code opens a room; never "not found".

### Chat header / first view
Row 1: mark + `<h1 id="chat-title">Humgram</h1>` | tier chip + Settings (42px). Row 2: static badge chip, lock + "Room 7F3A", `title`/sr "Both phones must show the same room badge". Row 3: full-width presence line (mono 11.5px, wraps, `aria-live="off"`). Then air strip (T1.2), banner slot, log, composer.
- Empty (bucket 0 messages): art + §4; times 24-hour HH:MM. Removed: me-chip, SEALED, status dot/text, on-air toast.

### Thread / bubbles
- Incoming: sender (as sent, else "Guest") + content + time. Outgoing: content + meta [status, time]; meta `aria-live="off"`; sr-only polite region for terminal changes.
- "Cancel" (active), "Retry" (failed/cancelled), aria "Cancel/Retry sending this message/photo/voice note", ≥28px; activating focuses the bubble `li` (`tabindex="-1"`).
- Receiving: muted placeholder at log end, sender + "Receiving… 2 of 3" (counter `aria-hidden`); swapped in place when complete; removed after 8 s without a chunk.
- Long text `overflow-wrap:anywhere`; photos max-height 320px; voice player T1.2.

### Wrong-room banner
Pinned between header and log, full width, `role="status" aria-live="polite"`; focus stays; composer usable. Order: alert glyph + heading → "This phone" "Room 7F3A" / "Other phone" "Room ····" (peer badge unreadable by design) → helper → "Change room". Rules §2.

### Settings (modal dialog; opens from Settings or tier chip)
Order: head + close → Your name (label, input "Guest", hint, error) → Room (label, chip "Room 7F3A", helper, "Change room") → `<details>` closed: "Link speed" + "Fast — 4.4 kbps" → divider, hint, "Clear history" (danger) → "ROBUSTO 0BSD · AES-256-GCM" → single primary "Save"; §4.

- Opens focusing name input; Enter submits. Invalid Save: error, focus input. Valid: close, focus opener, toast. Esc discards edits.
- Clear history: native `confirm`; confirm stops in-flight send, wipes (§3), closes, empty thread, toast; nothing stored → toast, stays.
- Removed: "Call sign", "Change passphrase", Apply, "Sound link", modem/AES paragraph, split actions.

### Change room
Both: cancel recorder, stop playback, clear timers, unmute, in-flight → cancelled, empty queue, close dialogs, drop key/badge, `forgetKeys()`, reset presence/banner, hide chat.

|Entry|Lands on|Focus|
|---|---|---|
|Settings|gate, Create, fresh code|active tab|
|Banner|gate, Join, empty|Join textarea|

## 2. State tables

### Gate

|State|Shows|Focus / live|
|---|---|---|
|Create default|Create panel, fresh code, Copy/Share|none on load|
|Join default|empty Join (tab; banner Change room)|banner entry → textarea|
|Field errors|inline, no mic prompt|field, alert|
|Copy / Share|"Copied" 2 s + live; failures select or toast; Share hidden unsupported|stays on Copy|
|Busy|spinner + busy label, others disabled|stays on CTA|
|Mic error|under CTA (§4)|CTA, alert|
|Success|chat|`#chat-title`|

### Send lifecycle

|Status|Bubble|Control|Timing source|
|---|---|---|---|
|queued|"Queued"|—|`txQueue` order|
|sending|"Sending… 12s" (ceil estimate, min 1, 1 Hz)|Cancel|chunk duration; re-plan on step-down|
|waiting|"Waiting for receipt…"|Cancel|`RECEIPT_TIMEOUT_MS` 2600 ms; 2 tries/tier, 4 at Safe|
|delivered|"Delivered"|—|`OutgoingJob` done|
|failed|"No reply. Is the other phone on this screen? Then Retry."; after 2 room failures add "Still no reply? Reload this page on both phones."|Retry|exhausted at Safe; encode error|
|cancelled|"Not sent — cancelled" (neutral, no alarm ring)|Retry|user|

- Cancel: `engine.stopPlayback()`, clear ack timer, `txJob = null`, `phase = "idle"`, unmute, drop from queue, ignore `done`, persist, `pump()`; no link penalty.
- Retry → queued (same id/ts). Load: queued/sending/waiting → failed. sr-only live: "Message delivered." / "Message failed — no reply." / "Message cancelled. Not sent."

### Presence / banner

|State|Enters|Header line|Banner|
|---|---|---|---|
|quiet|entered, nothing decoded|"Waiting to hear the other phone."|hidden|
|lastHeard (active)|valid frame decrypted + parsed|"Last heard from WREN-27 · 04:10" (or "the other phone")|hidden|
|heardUnreadable|frame fails AES-GCM open|"Heard the other phone, can't open its messages — different rooms?"|shown|

- lastHeard: name from latest valid data frame; time = latest valid frame; decrypts-but-fails-parse counts valid, never banner.
- Banner: first unreadable frame → shown until a valid frame or leaving; not dismissible, modal or toasted; after a valid-frame clear, re-shows/announces at most once per 8 s; no re-announce while shown.
- Never claims: wrong key/password/decryption failed/room not found, rooms differ as fact, a peer badge, blocked sending, delivered messages.

## 3. Data rules

|localStorage|Shape / rules|
|---|---|
|`humgram.v2.rooms`|`{v:1, rooms:{[roomId]:{at,messages:[]}}, earlier?:{at,messages:[]}}`; roomId 16 hex, never the code; messages unchanged (bucket = room); bucket created on first message; LRU 10 by `at` (never current/`earlier`); ≤400 messages; save failure keeps memory + existing toast; load coerces pending → failed.|
|`humgram.v2.name`|trimmed, Cc/Cf stripped, ≤24 UTF-8 bytes; `""` = Guest; written on gate submit and Settings Save.|
|`humgram.v2.tier`|unchanged|
|`humgram.v2.callSign`|legacy; adopted into `name` if absent and valid; removed.|
|`humgram.v2.history`|legacy → `earlier.messages` after validation; old key deleted only after `rooms` saves; never shown, never merged; `earlier` never a 16-hex id.|

- sessionStorage never written; remove legacy `humgram.v2.passphrase`. Reload → gate.
- Memory only: code (dropped after key/badge/roomId derivation), non-extractable key, 4-hex badge; `forgetKeys()` + dropped refs on Change room; bytes[32..63] never exposed.
- Code never in URL, hash, title, logs, errors, toasts, storage or data attributes; Share text has no URL. Wire name defaults "Guest"; planner uses UTF-8 bytes.

|Action|Deletes|Stops|Keeps|
|---|---|---|---|
|Clear history|all buckets, `earlier`, `humgram.v2.rooms`|in-flight send, queue, timers|room, key, name, tier|
|Change room|nothing (in-flight saved cancelled)|session, recorder, dialogs|history, name, tier|

## 4. Copy deck

|Where|String|
|---|---|
|Gate|"Humgram"; "Encrypted text, photos and voice notes between nearby phones, carried by sound."|
|Your name|"Your name"; placeholder "Guest"; "Shown on your messages. Leave blank to appear as Guest."; "That name is too long. Shorten it and try again."|
|Tabs|"Create a room"; "Join a room"; aria-label "Room"|
|Create|"Room code"; "The other phone enters this under Join a room."; "Copy" → "Copied"; "Share"; "Open room" / "Opening microphone…"|
|Create feedback|"Room code copied."; "Couldn't copy automatically. Select the code and copy it."; "Couldn't open sharing."|
|Join|"Room code"; placeholder "Type the 6 words"; "Capitals and dashes don't matter."; "Enter all 6 words."; "Word N isn't a room word."; "Join room" / "Joining…"|
|Mic errors|"Microphone blocked. Allow it for this page in browser settings, then try again."; other failures keep today's short lines|
|How it works|"How it works"; 1 "Open this page on both phones and allow the microphone." 2 "Create on one phone, join with its 6 words on the other. Both phones must show the same room badge." 3 "Send text, a photo or a voice note. The other phone answers with a receipt."|
|Header|"Room 7F3A"; "Both phones must show the same room badge"; "Waiting to hear the other phone."; "Last heard from WREN-27 · 04:10"; "Heard the other phone, can't open its messages — different rooms?"|
|Empty|"It's quiet on the air."; "Send the first message below. Keep both phones close and the room fairly quiet."|
|Banner|heading = unreadable line; "This phone" "Room 7F3A"; "Other phone" "Room ····" (aria "Other phone's room badge: not readable"); helper = tooltip line; "Change room"|
|Bubbles|"Queued"; "Sending… 12s"; "Waiting for receipt…"; "Delivered"; "Cancel"; "Retry"; "Not sent — cancelled"; "Receiving… 2 of 3" (aria "Receiving a message from WREN-27"); failure copy §2|
|Live (sr-only)|"Message delivered."; "Message failed — no reply."; "Message cancelled. Not sent."|
|Settings|"Settings"; "Close settings"; "Your name" as gate; "Room"; "Room 7F3A"; helper; "Change room"; "Link speed"; "Fast — 4.4 kbps"; tier paragraph with "passphrase" → "room code"; "Save"; "Name saved." / "Saved — you'll appear as Guest."|
|Clear history|"Removes all messages and media on this phone."; "Clear history"; confirm "Erase all messages, photos and voice notes on this phone? This can't be undone."; "History cleared."; "Nothing to clear."|
|About|"ROBUSTO 0BSD · AES-256-GCM"|
|Unchanged|composer; dialogs; tier chip aria; tier toasts; storage toast.|

Open questions: none.
