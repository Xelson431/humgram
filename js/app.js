// Humgram app: rooms gate, chat UI, air strip, encrypted TX/RX orchestration, voice notes, per-room persistence.
import { AudioEngine } from "./audio.js";
import { createModem, MODEM_CALLSIGN } from "./modem.js";
import { deriveRoomKey, seal, open as openSealed, forgetKeys } from "./crypto.js";
import { generateRoomCode, normalizeRoomCode } from "./rooms.js";
import {
  TYPE, TIERS, MAX_TOTAL, RECEIPT_MODE, RECEIPT_CAPACITY, RECEIPT_TIMEOUT_MS,
  AUDIO_FORMATS, audioFormatForMime, buildDataFrame, buildReceipt, parseInner,
  Reassembler, OutgoingJob, LinkTier, estimateSeconds, tierKbps, formatSeconds, formatVoiceDuration,
  cleanDisplayName,
} from "./protocol.js";

const STORE_ROOMS = "humgram.v2.rooms";
const STORE_NAME = "humgram.v2.name";
const STORE_TIER = "humgram.v2.tier";
const LEGACY_CALLSIGN = "humgram.v2.callSign";
const LEGACY_HISTORY = "humgram.v2.history";
const LEGACY_SESSION_PASSPHRASE = "humgram.v2.passphrase";
const ROOM_LIMIT = 10;
const ROOM_ID_RE = /^[0-9a-f]{16}$/;
const PHOTO_TARGET = 16000; // bytes: aim for a photo whose airtime stays reasonable on Fast
const PHOTO_MAX = 48000;
const MAX_HISTORY = 400;
const MAX_RECORD_MS = 15000; // longest voice note; ~15 s of 16 kbps Opus ≈ 30 KB
const RX_STALE_MS = 8000;
const BANNER_QUIET_MS = 8000;

const PRESENCE_QUIET = "Waiting to hear the other phone.";
const PRESENCE_UNREADABLE = "Heard the other phone, can't open its messages — different rooms?";
const NAME_TOO_LONG = "That name is too long. Shorten it and try again.";
const FAILED_COPY = "No reply. Is the other phone on this screen? Then Retry.";
const FAILED_COPY_RELOAD = " Still no reply? Reload this page on both phones.";
const CONFIRM_CLEAR = "Erase all messages, photos and voice notes on this phone? This can't be undone.";

const $ = (id) => document.getElementById(id);
const el = {};
for (const id of [
  "gate", "gate-form", "gate-name", "gate-name-error", "gate-tabs", "gate-tab-create", "gate-tab-join",
  "gate-panel-create", "gate-panel-join", "create-code", "copy-code", "share-code",
  "create-go", "create-go-label", "create-go-spinner",
  "join-code", "join-error", "join-go", "join-go-label", "join-go-spinner", "gate-error",
  "chat", "chat-title", "topbar", "tier-chip", "tier-bars", "tier-name", "tier-rate", "settings-btn",
  "room-badge-text", "presence", "air", "air-canvas", "air-label", "air-detail",
  "air-progress", "air-progress-bar", "room-banner", "banner-this-room", "banner-change-room",
  "messages", "empty", "message-list",
  "composer-form", "attach-btn", "record-btn", "photo-input", "msg-input", "send-btn", "toast", "live",
  "recorder", "rec-cancel", "rec-stop", "rec-time",
  "photo-dialog", "photo-preview", "photo-meta", "photo-cancel", "photo-send",
  "audio-dialog", "audio-player", "audio-preview", "audio-meta", "audio-cancel", "audio-send",
  "settings-dialog", "settings-form", "settings-close", "settings-name", "settings-name-error", "settings-badge-text",
  "settings-change-room", "link-speed-summary", "link-facts-text", "clear-history",
]) el[id] = $(id);

// ---------- state ----------
let engine = null;
let modem = null;
let onAir = false;
let gateBusy = false;
let gateTab = "create";
let gateCode = "";          // generated room code, memory only; dropped once its key is derived or an attempt fails
let copiedTimer = 0;
let myName = "";            // "" = Guest
let cryptoKey = null;
let roomBadge = "";         // 4 lowercase hex
let currentRoomId = null;   // 16 lowercase hex, storage only
let link = new LinkTier();
let messages = [];          // the current room's bucket
const msgById = new Map();
const msgEls = new Map();
let reassembler = new Reassembler();
let ackQueue = [];          // { msgId, nextExpected } receipts waiting to play
let rxProgress = null;      // { msgId, received, total, sender }
let rxTimer = 0;
let receivingEl = null;
let txQueue = [];           // outgoing messages waiting for the air
let txJob = null;           // { msg, job: OutgoingJob, current: { chunkIdx, chunkCount, startedAt, duration }, startedMs }
let phase = "idle";         // idle | tx | tx-wait | ack-tx
let ackTimer = 0;
let countdownTimer = 0;
let txResendAfterAck = false;
let pendingPhoto = null;
let pendingVoice = null;
let recorder = null;        // { mediaRecorder, chunks, startedAt, timer, mimeType, cancelled, stoppedAt }
let toastTimer = 0;
let storageWarned = false;
let sessionFailures = 0;
let lastHeardAt = 0;
let lastHeardName = "";
let heardUnreadable = false;
let bannerShown = false;
let bannerClearedAt = 0;
let settingsOpener = null;
let dialogPlayer = null;
let wakeLock = null;
let frameQueue = Promise.resolve();

// ---------- small helpers ----------
const utf8 = new TextEncoder();
const textDecoder = new TextDecoder();

function newId() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] || 1;
}

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
}
function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}

function wireName() { return myName || "Guest"; }
function wireNameBytes() { return utf8.encode(wireName()).length; }

function bytesToDataUrl(bytes, mime) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(binary)}`;
}
function dataUrlToBytes(dataUrl) {
  const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// 24-hour HH:MM, independent of locale.
function formatTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function messageTypeCode(msg) {
  if (msg.type === "text") return TYPE.TEXT;
  if (msg.type === "image") return TYPE.PHOTO;
  return TYPE.VOICE;
}

function messageBytes(msg) {
  if (msg.type === "text") return utf8.encode(msg.text || "");
  if (msg.type === "image" && msg.imageDataUrl) return dataUrlToBytes(msg.imageDataUrl);
  if (msg.type === "voice" && msg.audioDataUrl) {
    const audio = dataUrlToBytes(msg.audioDataUrl);
    const out = new Uint8Array(1 + audio.length);
    out[0] = audioFormatForMime(msg.mime || msg.audioDataUrl.slice(5, msg.audioDataUrl.indexOf(";")));
    out.set(audio, 1);
    return out;
  }
  return null;
}

function toast(text) {
  el.toast.textContent = text;
  // #toast lives inside the chat header; while the gate is showing, pin it to the gate instead.
  const onGate = el.chat.hidden;
  const host = onGate ? el.gate : el.topbar;
  if (el.toast.parentElement !== host) host.append(el.toast);
  el.toast.classList.toggle("toast--gate", onGate);
  el.toast.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.classList.remove("is-on"); }, 3800);
}

const EASE_IN = "cubic-bezier(.4,0,1,1)"; // dialog exit; kept as a constant so motion-lint reads it as an exit, not an entrance
function closeDialog(d, done) {
  if (!d.open) { if (done) done(); return; }
  if (d.dataset.closing) return;
  const finish = () => {
    d.close();
    delete d.dataset.closing;
    if (done) done();
  };
  if (reduceMotion.matches || typeof d.animate !== "function") { finish(); return; }
  d.dataset.closing = "";
  const anim = d.animate(
    [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(6px) scale(.97)" }],
    { duration: 180, easing: EASE_IN }
  );
  anim.finished.then(finish, finish);
}

function announce(text) {
  el.live.textContent = "";
  requestAnimationFrame(() => { el.live.textContent = text; });
}

function setFieldError(input, errEl, text) {
  errEl.hidden = !text;
  errEl.textContent = text || "";
  if (text) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

// ---------- storage: per-room buckets ----------
function sanitizeMessages(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(-MAX_HISTORY)) {
    if (!raw || typeof raw.id !== "number" || !raw.type || !raw.dir) continue;
    const msg = { ...raw };
    if (msg.dir === "out" && ["queued", "sending", "waiting"].includes(msg.status)) msg.status = "failed";
    if (typeof msg.sender === "string") msg.sender = cleanDisplayName(msg.sender).name;
    out.push(msg);
  }
  return out;
}

function loadRooms() {
  const data = loadJSON(STORE_ROOMS, null);
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const out = { v: 1, rooms: {} };
  if (data.rooms && typeof data.rooms === "object") {
    for (const [id, bucket] of Object.entries(data.rooms)) {
      if (!ROOM_ID_RE.test(id) || !bucket || typeof bucket !== "object") continue;
      out.rooms[id] = { at: Number(bucket.at) || 0, messages: sanitizeMessages(bucket.messages) };
    }
  }
  if (data.earlier && typeof data.earlier === "object") {
    out.earlier = { at: Number(data.earlier.at) || 0, messages: sanitizeMessages(data.earlier.messages) };
  }
  return out;
}

function persistHistory() {
  if (!currentRoomId) return;
  const data = loadRooms() || { v: 1, rooms: {} };
  if (messages.length) data.rooms[currentRoomId] = { at: Date.now(), messages };
  else delete data.rooms[currentRoomId];
  // LRU 10 rooms by `at`; the current room and `earlier` are never dropped.
  const others = Object.keys(data.rooms).filter((id) => id !== currentRoomId).sort((a, b) => data.rooms[a].at - data.rooms[b].at);
  while (Object.keys(data.rooms).length > ROOM_LIMIT && others.length) delete data.rooms[others.shift()];
  if (saveJSON(STORE_ROOMS, data) || storageWarned) return;
  storageWarned = true;
  toast("Couldn't save chat history — this browser's storage is full.");
}

function loadName() {
  let raw = null;
  try { raw = localStorage.getItem(STORE_NAME); } catch { /* private mode */ }
  if (raw === null) return "";
  const c = cleanDisplayName(raw);
  return c.tooLong ? "" : c.name;
}

function migrateStorage() {
  // Legacy call sign -> name, only when no name is stored yet and the old value is valid.
  let legacyCallSign = null;
  try { legacyCallSign = localStorage.getItem(LEGACY_CALLSIGN); } catch { /* private mode */ }
  if (legacyCallSign !== null) {
    let hasName = true;
    try { hasName = localStorage.getItem(STORE_NAME) !== null; } catch { /* private mode */ }
    const c = cleanDisplayName(legacyCallSign);
    if (!hasName && c.name && !c.tooLong) {
      try { localStorage.setItem(STORE_NAME, c.name); } catch { /* private mode */ }
    }
    try { localStorage.removeItem(LEGACY_CALLSIGN); } catch { /* private mode */ }
  }
  // Legacy history array -> earlier.messages (never shown, never merged); old key goes only after rooms saves.
  let legacyHistory = null;
  try { legacyHistory = localStorage.getItem(LEGACY_HISTORY); } catch { /* private mode */ }
  if (legacyHistory !== null) {
    let parsed = null;
    try { parsed = JSON.parse(legacyHistory); } catch { /* not ours */ }
    if (Array.isArray(parsed)) {
      const data = loadRooms() || { v: 1, rooms: {} };
      if (!data.earlier) data.earlier = { at: Date.now(), messages: sanitizeMessages(parsed) };
      if (saveJSON(STORE_ROOMS, data)) {
        try { localStorage.removeItem(LEGACY_HISTORY); } catch { /* private mode */ }
      }
    }
  }
}

// ---------- icons (inline, static) ----------
function svg(paths) {
  return `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
const ICONS = {
  clock: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>`),
  check2: svg(`<path d="M1.5 12.5l4.5 4.5L15 7"/><path d="M9.5 15.5l1.5 1.5L21 6"/>`),
  alert: svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7.5V13"/><circle cx="12" cy="16.6" r=".9" fill="currentColor" stroke="none"/>`),
  retry: svg(`<path d="M4 12a8 8 0 0113.7-5.7L20 8"/><path d="M20 4v4h-4"/><path d="M20 12a8 8 0 01-13.7 5.7L4 16"/><path d="M4 20v-4h4"/>`),
  mic: svg(`<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0013 0"/><path d="M12 17.5V21M8.5 21h7"/>`),
};

// ---------- message rendering ----------
// Remaining time for the bubble countdown: planned airtime minus wall time since the job started (min 1 s).
function sendingRemaining(msg) {
  if (!txJob || txJob.msg !== msg) return 1;
  const elapsed = (performance.now() - txJob.startedMs) / 1000;
  return Math.max(1, Math.ceil(txJob.job.plan.seconds - elapsed));
}

function statusSpec(msg) {
  switch (msg.status) {
    case "queued": return { icon: "clock", text: "Queued", cls: "", action: null };
    case "sending": return { icon: "spinner", text: `Sending… ${sendingRemaining(msg)}s`, cls: "", action: "cancel" };
    case "waiting": return { icon: "clock", text: "Waiting for receipt…", cls: "", action: "cancel" };
    case "delivered": return { icon: "check2", text: "Delivered", cls: "status--delivered", action: null };
    case "failed":
      return {
        icon: "alert",
        text: FAILED_COPY + (sessionFailures >= 2 ? FAILED_COPY_RELOAD : ""),
        cls: "status--failed",
        action: "retry",
      };
    case "cancelled": return { icon: "clock", text: "Not sent — cancelled", cls: "status--cancelled", action: "retry" };
    default: return { icon: "clock", text: "", cls: "", action: null };
  }
}

function syncBubble(msg, bubble) {
  bubble.classList.toggle("bubble--failed", msg.status === "failed");
  const spec = statusSpec(msg);
  const st = bubble.querySelector(".status");
  if (st) {
    if (st.dataset.state !== msg.status) {
      st.dataset.state = msg.status;
      st.className = "status" + (spec.cls ? " " + spec.cls : "");
      st.textContent = "";
      if (spec.icon === "spinner") {
        const spin = document.createElement("span");
        spin.className = "spinner spinner--sm";
        st.append(spin);
      } else {
        const icon = document.createElement("span");
        icon.className = "status__icon";
        icon.innerHTML = ICONS[spec.icon] || "";
        st.append(icon);
      }
      const text = document.createElement("span");
      text.className = "status__text";
      text.textContent = spec.text;
      st.append(text);
      void st.offsetWidth; // restart the 140ms swap fade
      st.classList.add("status--swap");
    } else {
      const text = st.querySelector(".status__text");
      if (text && text.textContent !== spec.text) text.textContent = spec.text;
    }
  }
  let btn = bubble.querySelector(".msg-action");
  const want = msg.dir === "out" ? spec.action : null;
  if (!want) {
    if (btn) btn.remove();
    return;
  }
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "retry msg-action";
    btn.addEventListener("click", () => {
      if (btn.dataset.act === "cancel") cancelTx(msg);
      else retryMessage(msg);
      focusBubble(msg);
    });
    bubble.append(btn);
  }
  const noun = msg.type === "image" ? "photo" : msg.type === "voice" ? "voice note" : "message";
  const label = want === "cancel" ? "Cancel" : "Retry";
  btn.dataset.act = want;
  btn.className = "retry msg-action" + (want === "cancel" ? " retry--cancel" : "");
  btn.setAttribute("aria-label", `${label} sending this ${noun}`);
  btn.innerHTML = (want === "retry" ? ICONS.retry : "") + `<span>${label}</span>`;
}

function focusBubble(msg) {
  const li = msgEls.get(msg.id);
  if (li) li.focus();
}

// ---------- voice player: custom transport (bubbles + preview dialog) ----------
const GLYPH = {
  play: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M8.2 5.4v13.2L19 12z" fill="currentColor"/></svg>`,
  pause: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.2" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1.2" fill="currentColor"/></svg>`,
  replay: `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M12 5V1L7 6l5 5V7c3.3 0 6 2.7 6 6s-2.7 6-6 6-6-2.7-6-6H4c0 4.4 3.6 8 8 8s8-3.6 8-8-3.6-8-8-8z" fill="currentColor"/></svg>`,
};
const PLAYER_HTML = `<audio preload="metadata" hidden></audio>
  <button class="player__play" type="button" aria-label="Play voice note"></button>
  <div class="player__main">
    <span class="player__time" aria-hidden="true">0:00 <i>/</i> –:––</span>
    <input class="player__seek" type="range" min="0" max="0" step="0.1" value="0" aria-label="Seek voice note">
  </div>`;

const players = new Set();
let playingAudio = null;

const clockText = (seconds, roundUp) =>
  formatVoiceDuration(roundUp ? Math.ceil(seconds) : Math.floor(seconds));

function wirePlayer(root, audio, fallback = 0) {
  const playBtn = root.querySelector(".player__play");
  const timeEl = root.querySelector(".player__time");
  const seek = root.querySelector(".player__seek");
  const ac = new AbortController();
  const on = (target, type, fn) => target.addEventListener(type, fn, { signal: ac.signal });
  let raf = 0;
  let ended = false;
  let cleared = false; // dialog src was removed; ignore a stale duration until new metadata loads

  const total = () => {
    if (cleared) return 0;
    const d = audio.duration;
    return Number.isFinite(d) && d > 0 ? d : fallback || 0;
  };
  const glyph = (name) => {
    playBtn.innerHTML = GLYPH[name];
    playBtn.setAttribute("aria-label", name === "pause" ? "Pause voice note" : name === "replay" ? "Replay voice note" : "Play voice note");
  };
  const render = () => {
    const t = total();
    const cur = t > 0 ? Math.min(ended ? t : audio.currentTime || 0, t) : 0;
    root.style.setProperty("--p", t > 0 ? `${(cur / t * 100).toFixed(1)}%` : "0%");
    timeEl.innerHTML = t > 0
      ? `${clockText(cur)} <i>/</i> ${clockText(t, true)}`
      : `0:00 <i>/</i> –:––`;
    seek.max = String(t > 0 ? t : 0);
    seek.value = String(cur);
    if (t > 0) seek.setAttribute("aria-valuetext", `${clockText(cur)} of ${clockText(t, true)}`);
    else seek.removeAttribute("aria-valuetext");
  };
  const stopRaf = () => { cancelAnimationFrame(raf); raf = 0; };
  const tick = () => { render(); if (!ended) raf = requestAnimationFrame(tick); };
  const play = () => {
    if (playingAudio && playingAudio !== audio) playingAudio.pause();
    cleared = false;
    if (ended || (total() > 0 && audio.currentTime >= total())) {
      ended = false;
      audio.currentTime = 0;
      render();
    }
    const p = audio.play();
    if (p && p.catch) p.catch(() => { render(); });
  };

  on(playBtn, "click", () => { if (audio.paused || ended) play(); else audio.pause(); });
  on(audio, "play", () => {
    if (playingAudio && playingAudio !== audio) playingAudio.pause();
    playingAudio = audio;
    ended = false;
    glyph("pause");
    stopRaf();
    raf = requestAnimationFrame(tick);
  });
  on(audio, "pause", () => {
    stopRaf();
    if (audio.ended) return;
    if (playingAudio === audio) playingAudio = null;
    glyph("play");
    render();
  });
  on(audio, "ended", () => {
    stopRaf();
    ended = true;
    if (playingAudio === audio) playingAudio = null;
    glyph("replay");
    render();
  });
  on(audio, "loadedmetadata", () => { cleared = false; render(); });
  on(audio, "durationchange", () => { if (Number.isFinite(audio.duration)) cleared = false; render(); });
  on(audio, "timeupdate", render);
  on(audio, "seeked", render);
  on(seek, "input", () => {
    const t = total();
    if (!(t > 0)) return;
    ended = false;
    try { audio.currentTime = Math.min(t, Math.max(0, Number(seek.value) || 0)); } catch { /* not seekable yet */ }
    glyph(audio.paused ? "play" : "pause");
    render();
  });

  const player = {
    root,
    audio,
    destroy() {
      stopRaf();
      ac.abort();
      audio.pause();
      if (playingAudio === audio) playingAudio = null;
      players.delete(player);
    },
    reset() {
      stopRaf();
      audio.pause();
      if (playingAudio === audio) playingAudio = null;
      audio.removeAttribute("src");
      ended = false;
      cleared = true;
      fallback = 0;
      glyph("play");
      root.style.setProperty("--p", "0%");
      timeEl.innerHTML = `0:00 <i>/</i> –:––`;
      seek.max = "0";
      seek.value = "0";
      seek.removeAttribute("aria-valuetext");
    },
  };
  players.add(player);
  glyph("play");
  render();
  return player;
}

function destroyPlayersWithin(container) {
  for (const p of [...players]) if (container.contains(p.root)) p.destroy();
}

function buildVoicePlayer(msg) {
  const root = document.createElement("div");
  root.className = "player";
  root.dataset.dir = msg.dir === "out" ? "out" : "in";
  root.innerHTML = PLAYER_HTML;
  const audio = root.querySelector("audio");
  audio.className = "voice__audio";
  audio.src = msg.audioDataUrl;
  wirePlayer(root, audio, msg.dir === "out" ? msg.duration || 0 : 0);
  return root;
}

function buildVoiceElement(msg) {
  const wrap = document.createElement("div");
  wrap.className = "voice";
  const label = document.createElement("div");
  label.className = "voice__label";
  const icon = document.createElement("span");
  icon.className = "voice__icon";
  icon.innerHTML = ICONS.mic;
  const text = document.createElement("span");
  text.textContent = "Voice note" + (msg.duration ? ` · ${formatVoiceDuration(msg.duration)}` : "");
  label.append(icon, text);
  wrap.append(label, buildVoicePlayer(msg));
  return wrap;
}

function buildMessageEl(msg) {
  const li = document.createElement("li");
  li.className = `msg ${msg.dir === "out" ? "msg--out" : "msg--in"}`;
  li.dataset.id = String(msg.id);
  li.tabIndex = -1;
  const bubble = document.createElement("article");
  bubble.className = `bubble ${msg.dir === "out" ? "bubble--out" : "bubble--in"}` + (msg.type === "voice" ? " bubble--voice" : "");

  if (msg.dir === "in") {
    const sender = document.createElement("div");
    sender.className = "bubble__sender";
    sender.textContent = msg.sender || "Guest";
    bubble.append(sender);
  }
  if (msg.type === "image") {
    const img = document.createElement("img");
    img.className = "bubble__img";
    img.src = msg.imageDataUrl;
    img.alt = msg.dir === "in" ? `Photo from ${msg.sender || "the other device"}` : "Photo you sent";
    if (msg.width) img.width = msg.width;
    if (msg.height) img.height = msg.height;
    img.decoding = "async";
    bubble.append(img);
  } else if (msg.type === "voice") {
    bubble.append(buildVoiceElement(msg));
  } else {
    const p = document.createElement("p");
    p.className = "bubble__text";
    p.textContent = msg.text || "";
    bubble.append(p);
  }
  const meta = document.createElement("div");
  meta.className = "bubble__meta";
  if (msg.dir === "out") {
    // Status/time changes must not be read out by the log's live region; terminal changes use #live instead.
    meta.setAttribute("aria-live", "off");
    const st = document.createElement("span");
    st.className = "status";
    meta.append(st);
    const dot = document.createElement("span");
    dot.className = "bubble__dot";
    dot.setAttribute("aria-hidden", "true");
    dot.textContent = "·";
    meta.append(dot);
  }
  const time = document.createElement("time");
  time.dateTime = new Date(msg.ts).toISOString();
  time.textContent = formatTime(msg.ts);
  meta.append(time);
  bubble.append(meta);
  li.append(bubble);
  syncBubble(msg, bubble);
  return li;
}

function appendMessageEl(msg) {
  if (msgEls.has(msg.id)) return;
  const li = buildMessageEl(msg);
  msgEls.set(msg.id, li);
  // Swap the receiving placeholder in place when the message completes.
  if (receivingEl && receivingEl.parentNode === el["message-list"]) el["message-list"].insertBefore(li, receivingEl);
  else el["message-list"].append(li);
}

function updateMsgEl(msg) {
  const li = msgEls.get(msg.id);
  if (!li) return;
  syncBubble(msg, li.firstElementChild);
}

function renderAll() {
  destroyPlayersWithin(el["message-list"]);
  el["message-list"].textContent = "";
  msgEls.clear();
  receivingEl = null;
  for (const msg of messages) appendMessageEl(msg);
  el.empty.hidden = messages.length > 0;
  if (rxProgress) renderReceiving();
  scrollToBottom();
}

function scrollToBottom() {
  requestAnimationFrame(() => { el.messages.scrollTop = el.messages.scrollHeight; });
}

// ---------- receiving placeholder ----------
function renderReceiving() {
  if (!rxProgress) {
    if (receivingEl) { receivingEl.remove(); receivingEl = null; }
    return;
  }
  const { sender, received, total } = rxProgress;
  const label = `Receiving a message from ${sender}`;
  if (!receivingEl) {
    const li = document.createElement("li");
    li.className = "msg msg--in msg--receiving";
    li.setAttribute("role", "status");
    const bubble = document.createElement("article");
    bubble.className = "bubble bubble--in";
    bubble.setAttribute("aria-hidden", "true");
    const senderEl = document.createElement("div");
    senderEl.className = "bubble__sender";
    const textEl = document.createElement("p");
    textEl.className = "bubble__text";
    textEl.append("Receiving… ");
    const countEl = document.createElement("span");
    countEl.className = "rx-count";
    countEl.setAttribute("aria-hidden", "true");
    textEl.append(countEl);
    bubble.append(senderEl, textEl);
    li.append(bubble);
    li._sender = senderEl;
    li._count = countEl;
    receivingEl = li;
  }
  receivingEl.setAttribute("aria-label", label);
  receivingEl._sender.textContent = sender;
  receivingEl._count.textContent = `${received} of ${total}`;
  if (el["message-list"].lastElementChild !== receivingEl) el["message-list"].append(receivingEl);
  scrollToBottom();
}

function clearRx() {
  clearTimeout(rxTimer); rxTimer = 0;
  rxProgress = null;
  renderReceiving();
}

function deliverIncoming(msgId, res, sender) {
  if (msgById.has(msgId)) return;
  let msg;
  try {
    if (res.type === TYPE.TEXT) {
      msg = { id: msgId, dir: "in", type: "text", text: textDecoder.decode(res.payload), sender, ts: Date.now() };
    } else if (res.type === TYPE.PHOTO) {
      msg = { id: msgId, dir: "in", type: "image", imageDataUrl: bytesToDataUrl(res.payload, "image/jpeg"), sender, ts: Date.now(), size: res.payload.length };
    } else if (res.type === TYPE.VOICE) {
      if (res.payload.length < 2) return;
      const mime = AUDIO_FORMATS[res.payload[0]] || AUDIO_FORMATS[1];
      msg = {
        id: msgId, dir: "in", type: "voice", mime, audioDataUrl: bytesToDataUrl(res.payload.subarray(1), mime),
        sender, ts: Date.now(), size: res.payload.length - 1,
      };
    } else return;
  } catch { return; }
  messages.push(msg);
  msgById.set(msgId, msg);
  if (messages.length > MAX_HISTORY) {
    for (const dropped of messages.splice(0, messages.length - MAX_HISTORY)) msgById.delete(dropped.id);
    renderAll();
  } else {
    appendMessageEl(msg);
    el.empty.hidden = true;
    scrollToBottom();
  }
  persistHistory();
  if (navigator.vibrate) { try { navigator.vibrate(40); } catch { /* not allowed */ } }
}

function enqueueOutgoing(msg) {
  messages.push(msg);
  msgById.set(msg.id, msg);
  if (messages.length > MAX_HISTORY) {
    for (const dropped of messages.splice(0, messages.length - MAX_HISTORY)) msgById.delete(dropped.id);
    renderAll();
  } else {
    appendMessageEl(msg);
    el.empty.hidden = true;
    scrollToBottom();
  }
  persistHistory();
  txQueue.push(msg);
  pump();
}

function retryMessage(msg) {
  if ((msg.status !== "failed" && msg.status !== "cancelled") || !onAir) return;
  msg.status = "queued";
  updateMsgEl(msg);
  persistHistory();
  txQueue.push(msg);
  pump();
}

// ---------- link tiers ----------
function persistTier() { saveJSON(STORE_TIER, { tier: link.tier, streak: link.streak, cooldown: link.cooldown }); }

function updateTierUI() {
  const t = TIERS[link.tier];
  const kbps = tierKbps(link.tier).toFixed(1);
  el["tier-bars"].dataset.tier = String(link.tier);
  el["tier-name"].textContent = t.name;
  el["tier-rate"].textContent = `${kbps}k`;
  el["tier-chip"].setAttribute("aria-label", `Link speed: ${t.name}, up to ${kbps} kilobits per second. Opens settings.`);
  el["link-speed-summary"].textContent = `${t.name} — ${kbps} kbps`;
  el["link-facts-text"].textContent =
    `Now: ${t.name} — ${t.detail}, up to about ${kbps} kbps with receipts. ` +
    `Humgram starts at Fast, tries a faster speed after two clean sends in a row (Turbo, then Ludicrous), ` +
    `and drops a step when a send gets no reply. Everything you send is locked with your room code before it ` +
    `leaves the speaker.`;
}

// ---------- presence + wrong-room banner ----------
function updatePresence() {
  let text = PRESENCE_QUIET;
  if (heardUnreadable) text = PRESENCE_UNREADABLE;
  else if (lastHeardAt) text = `Last heard from ${lastHeardName || "the other phone"} · ${formatTime(lastHeardAt)}`;
  el.presence.textContent = text;
  el.presence.classList.toggle("presence--warn", heardUnreadable);
  const label = roomBadge ? `Room ${roomBadge.toUpperCase()}` : "Room 0000"; // dropped badge (Change room) resets to the placeholder
  el["room-badge-text"].textContent = label;
  el["banner-this-room"].textContent = label;
  el["settings-badge-text"].textContent = label;
  el["room-banner"].hidden = !bannerShown;
}

// A frame failed AES-GCM open: heard, but unreadable. First one shows the banner at once; after a
// valid frame cleared it, it re-shows at most once per 8 s.
function noteUnreadable() {
  heardUnreadable = true;
  if (!bannerShown && Date.now() - bannerClearedAt >= BANNER_QUIET_MS) bannerShown = true;
  updatePresence();
}

// A frame opened: lastHeard (name only from data frames), clears the unreadable state/banner.
function noteHeard(name, updateName) {
  heardUnreadable = false;
  lastHeardAt = Date.now();
  if (updateName) lastHeardName = name;
  if (bannerShown) { bannerShown = false; bannerClearedAt = Date.now(); }
  updatePresence();
}

// ---------- encrypted frame pipeline ----------
function onDecodedFrame(info) {
  frameQueue = frameQueue.then(() => handleDecoded(info)).catch((err) => console.error("frame", err));
}

async function handleDecoded({ bytes }) {
  if (!cryptoKey) return;
  const plain = await openSealed(cryptoKey, bytes, bytes.length);
  if (!plain) { noteUnreadable(); return; }
  const frame = parseInner(plain);
  if (!frame) { noteHeard(null, false); return; } // opened but unparseable: counts as heard, keeps the last name
  if (frame.type === TYPE.RECEIPT) { noteHeard(null, false); handleReceipt(frame); return; }
  const known = msgById.get(frame.msgId);
  if (known && known.dir === "out") return; // our own frame echoed back
  noteHeard(cleanDisplayName(frame.name || "").name, true); // remote names are untrusted
  processIncoming(frame);
}

function processIncoming(frame) {
  const res = reassembler.add(frame);
  const sender = cleanDisplayName(frame.name || "").name || "Guest";
  if (res.complete) {
    rxProgress = null;
    clearTimeout(rxTimer); rxTimer = 0;
    deliverIncoming(frame.msgId, res, sender);
    renderReceiving();
  } else {
    const p = reassembler.progress(frame.msgId);
    if (p && p.next > 0) {
      rxProgress = { msgId: frame.msgId, received: p.next, total: frame.chunkCount, sender };
      clearTimeout(rxTimer);
      rxTimer = setTimeout(() => { rxTimer = 0; rxProgress = null; renderReceiving(); updateAirUI(); }, RX_STALE_MS);
    } else {
      rxProgress = null;
    }
    renderReceiving();
  }
  // Always answer with a receipt, also for duplicates: recovers a lost receipt.
  ackQueue.push({ msgId: frame.msgId, nextExpected: res.ackNext });

  if (phase === "tx-wait" && txJob) {
    // A peer's frame arrived while we waited for our receipt: answer it first, then resend our chunk.
    clearTimeout(ackTimer); ackTimer = 0;
    phase = "idle";
    txResendAfterAck = true;
  }
  updateAirUI();
  pump();
}

function onMicBlock(block) {
  let peak = 0;
  for (let i = 0; i < block.length; i += 4) {
    const a = Math.abs(block[i]);
    if (a > peak) peak = a;
  }
  airMicPeak = Math.max(airMicPeak * 0.55, peak);
  modem.push(block);
}

// ---------- transmission orchestration ----------
function startCountdown() {
  if (countdownTimer) return;
  countdownTimer = setInterval(() => {
    if (txJob && txJob.msg.status === "sending") updateMsgEl(txJob.msg);
  }, 500);
}
function stopCountdown() { clearInterval(countdownTimer); countdownTimer = 0; }

// Stops whatever is on the air right now: playback, ack timer, countdown, mute.
function stopActiveTx() {
  clearTimeout(ackTimer); ackTimer = 0;
  if (engine) { engine.stopPlayback(); engine.setMuted(false); }
  txJob = null;
  phase = "idle";
  txResendAfterAck = false;
  stopCountdown();
}

function pump() {
  if (!onAir || phase !== "idle") { updateAirUI(); return; }
  if (ackQueue.length) { void playAck(); return; }
  if (!txJob && txQueue.length) {
    const msg = txQueue.shift();
    const payload = messageBytes(msg);
    if (!payload) {
      msg.status = "failed"; updateMsgEl(msg); persistHistory();
      return pump();
    }
    txJob = {
      msg,
      job: new OutgoingJob({ msgId: msg.id, type: messageTypeCode(msg), payload, name: wireName(), tierIndex: link.tier }),
      current: null,
      startedMs: performance.now(),
    };
    txResendAfterAck = false;
    startCountdown();
  }
  if (txJob && (txResendAfterAck || !txJob.current)) {
    txResendAfterAck = false;
    void playTxChunk(txJob.job.currentAction());
    return;
  }
  updateAirUI();
}

async function playTxChunk(action) {
  const job = txJob;
  if (!job) return;
  const { msg } = job;
  const out = job.job;
  phase = "tx";
  rxProgress = null;
  renderReceiving();
  engine.setMuted(true);
  let encoded;
  try {
    const data = out.payload.subarray(action.offset, action.offset + action.length);
    const inner = buildDataFrame({
      type: out.type, msgId: out.msgId, chunkIdx: action.chunkIdx, chunkCount: action.chunkCount,
      totalLen: out.payload.length, name: out.name, data,
    }, action.ctLen);
    const wire = await seal(cryptoKey, inner, action.capacity);
    if (txJob !== job || phase !== "tx") return;
    encoded = modem.encode(action.mode, wire);
  } catch (err) {
    console.error("encode failed", err);
    if (txJob !== job) return;
    stopActiveTx();
    msg.status = "failed"; updateMsgEl(msg); persistHistory();
    announce("Message failed — no reply.");
    toast("Couldn't encrypt that message.");
    return pump();
  }
  job.current = {
    chunkIdx: action.chunkIdx, chunkCount: action.chunkCount,
    startedAt: 0, duration: encoded.samples.length / engine.sampleRate,
  };
  msg.status = "sending";
  updateMsgEl(msg);
  const handle = engine.play(encoded.samples);
  job.current.startedAt = handle.startedAt;
  updateAirUI();
  handle.done.then(() => {
    if (txJob !== job || phase !== "tx") return;
    engine.setMuted(false);
    phase = "tx-wait";
    armAckTimer();
    if (msg.status === "sending") { msg.status = "waiting"; updateMsgEl(msg); }
    updateAirUI();
  });
}

function armAckTimer() {
  clearTimeout(ackTimer);
  ackTimer = setTimeout(() => {
    ackTimer = 0;
    if (phase !== "tx-wait" || !txJob) return;
    handleTxAction(txJob.job.onTimeout());
  }, RECEIPT_TIMEOUT_MS);
}

function handleReceipt(frame) {
  if (!txJob || phase !== "tx-wait" || frame.msgId !== txJob.job.msgId) return;
  const action = txJob.job.onAck(frame.nextExpected);
  if (action.kind === "wait") return; // stale receipt: keep waiting, the timeout decides
  clearTimeout(ackTimer);
  ackTimer = 0;
  handleTxAction(action);
}

function handleTxAction(action) {
  if (action.kind === "send") {
    if (action.degraded) {
      link.onDegraded(txJob.job.tier);
      persistTier();
      updateTierUI();
      toast(`Link noisy — stepped down to ${TIERS[txJob.job.tier].name} (up to ${tierKbps(txJob.job.tier).toFixed(1)} kbps)`);
    }
    void playTxChunk(action);
    return;
  }
  if (action.kind === "done") { finishDelivered(); return; }
  if (action.kind === "failed") { finishFailed(); }
}

function finishDelivered() {
  const { msg, job } = txJob;
  stopActiveTx();
  msg.status = "delivered";
  updateMsgEl(msg);
  persistHistory();
  announce("Message delivered.");
  link.tier = job.tier;
  const res = link.onDelivered(job.retries === 0);
  persistTier();
  updateTierUI();
  if (res.promoted) toast(`Link upgraded to ${TIERS[res.tier].name} — up to ${tierKbps(res.tier).toFixed(1)} kbps`);
  updateAirUI();
  pump();
}

function finishFailed() {
  const { msg } = txJob;
  stopActiveTx();
  sessionFailures++;
  msg.status = "failed";
  updateMsgEl(msg);
  persistHistory();
  announce("Message failed — no reply.");
  link.onFailed();
  persistTier();
  updateTierUI();
  updateAirUI();
  pump();
}

// Cancel the active send: no link penalty, no receipt wait; the message can be retried later.
function cancelTx(msg) {
  if (!txJob || (msg && txJob.msg !== msg)) return;
  const active = txJob.msg;
  stopActiveTx();
  txQueue = txQueue.filter((m) => m !== active);
  active.status = "cancelled";
  updateMsgEl(active);
  persistHistory();
  announce("Message cancelled. Not sent.");
  updateAirUI();
  pump();
}

async function playAck() {
  const ack = ackQueue.shift();
  phase = "ack-tx";
  engine.setMuted(true);
  updateAirUI();
  let samples;
  try {
    const wire = await seal(cryptoKey, buildReceipt(ack.msgId, ack.nextExpected), RECEIPT_CAPACITY);
    if (phase !== "ack-tx") return;
    samples = modem.encode(RECEIPT_MODE, wire).samples;
  } catch (err) {
    console.error("receipt failed", err);
    engine.setMuted(false);
    if (phase === "ack-tx") phase = "idle";
    return pump();
  }
  const handle = engine.play(samples);
  handle.done.then(() => {
    engine.setMuted(false);
    if (phase !== "ack-tx") return;
    phase = "idle";
    pump();
  });
}

// ---------- air strip ----------
const AIR_COLS = 150;
const airRing = new Float32Array(AIR_COLS);
let airCanvasW = 0, airCanvasH = 0, airDpr = 1;
let airLastPush = 0, airMicPeak = 0;
const reduceMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

function resizeCanvas() {
  const canvas = el["air-canvas"];
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return;
  airDpr = Math.min(window.devicePixelRatio || 1, 2);
  airCanvasW = Math.round(rect.width * airDpr);
  airCanvasH = Math.round(rect.height * airDpr);
  if (canvas.width !== airCanvasW || canvas.height !== airCanvasH) {
    canvas.width = airCanvasW;
    canvas.height = airCanvasH;
  }
  drawAir();
}

function pushAir(v) {
  airRing.copyWithin(0, 1);
  airRing[AIR_COLS - 1] = Math.max(0, Math.min(1, v));
}

function playingValue() {
  const p = engine && engine.playing;
  if (!p) return null;
  const idx = Math.max(0, Math.min(p.samples.length - 1, Math.floor((engine.ctx.currentTime - p.startedAt) * engine.sampleRate)));
  const half = 1024;
  let peak = 0;
  const from = Math.max(0, idx - half), to = Math.min(p.samples.length, idx + half);
  for (let i = from; i < to; i += 4) {
    const a = Math.abs(p.samples[i]);
    if (a > peak) peak = a;
  }
  return Math.min(1, peak / 0.72);
}

function drawAir() {
  if (!airCanvasW || !airCanvasH) return;
  const g = el["air-canvas"].getContext("2d");
  g.clearRect(0, 0, airCanvasW, airCanvasH);
  const center = airCanvasH * 0.64;
  const maxH = airCanvasH * 0.25;
  const colW = airCanvasW / AIR_COLS;
  const barW = Math.max(airDpr, colW * 0.56);

  g.fillStyle = "rgba(125, 242, 189, 0.13)";
  g.fillRect(0, Math.round(center), airCanvasW, Math.max(1, Math.round(airDpr * 0.6)));

  for (let i = 0; i < AIR_COLS; i++) {
    const age = i / (AIR_COLS - 1);
    const h = Math.max(airDpr * 1.1, airRing[i] * maxH);
    const x = (i + 0.5) * colW - barW / 2;
    g.globalAlpha = 0.16 + 0.84 * age * age;
    g.fillStyle = i >= AIR_COLS - 2 ? "#f2fff9" : "#7df2bd";
    if (g.roundRect) {
      g.beginPath();
      g.roundRect(x, center - h, barW, h * 2, Math.min(barW / 2, airDpr * 1.4));
      g.fill();
    } else {
      g.fillRect(x, center - h, barW, h * 2);
    }
  }
  g.globalAlpha = 1;
}

function refreshStaticAir() {
  if (!reduceMotion.matches) return;
  airRing.fill(0);
  const p = engine && engine.playing;
  if (p) {
    for (let i = 0; i < AIR_COLS; i++) {
      const from = Math.floor((i / AIR_COLS) * p.samples.length);
      const to = Math.floor(((i + 1) / AIR_COLS) * p.samples.length);
      let peak = 0;
      for (let j = from; j < to; j += 8) peak = Math.max(peak, Math.abs(p.samples[j]));
      airRing[i] = Math.min(1, 0.15 + peak / 0.72);
    }
  }
  drawAir();
}

function tickTxAir() {
  if (phase !== "tx" || !txJob || !txJob.current) return;
  const c = txJob.current;
  const elapsed = Math.max(0, engine.ctx.currentTime - c.startedAt);
  el["air-detail"].textContent = `chunk ${c.chunkIdx + 1}/${c.chunkCount} · ${Math.max(0, c.duration - elapsed).toFixed(1)} s left`;
  el["air-progress-bar"].style.setProperty("--p", Math.min(1, elapsed / c.duration).toFixed(3));
}

function airLoop(ts) {
  requestAnimationFrame(airLoop);
  if (!onAir || document.hidden || reduceMotion.matches) return;
  if (ts - airLastPush >= 42) {
    airLastPush = ts;
    const tx = playingValue();
    if (tx !== null) pushAir(0.15 + 0.85 * tx);
    else if (airMicPeak < 0.03) pushAir(0);
    else { pushAir(Math.min(1, airMicPeak / 0.2)); airMicPeak *= 0.5; }
  }
  tickTxAir();
  drawAir();
}

function updateAirUI() {
  if (!onAir) return;
  let label = "LISTENING", detail = "waiting for a message", progress = null;

  if (phase === "tx" && txJob && txJob.current) {
    const c = txJob.current;
    const elapsed = Math.max(0, engine.ctx.currentTime - c.startedAt);
    label = "TRANSMITTING";
    detail = `chunk ${c.chunkIdx + 1}/${c.chunkCount} · ${Math.max(0, c.duration - elapsed).toFixed(1)} s left`;
    progress = Math.min(1, elapsed / c.duration);
  } else if (phase === "tx-wait") {
    label = "WAITING"; detail = "for the other side to answer";
  } else if (phase === "ack-tx") {
    label = "RECEIPT"; detail = "confirming delivery";
  } else if (rxProgress) {
    label = "RECEIVING";
    detail = `from ${rxProgress.sender} · chunk ${rxProgress.received}/${rxProgress.total}`;
    progress = Math.min(1, rxProgress.received / rxProgress.total);
  } else if (txJob) {
    label = "TRANSMITTING"; detail = "preparing the next chunk";
  }

  el["air-label"].textContent = label;
  el["air-detail"].textContent = detail;
  if (progress === null) el["air-progress"].hidden = true;
  else {
    el["air-progress"].hidden = false;
    el["air-progress-bar"].style.setProperty("--p", progress.toFixed(3));
  }
  refreshStaticAir();
}

// ---------- gate ----------
const TABS = ["create", "join"];

function clearGateErrors() {
  setFieldError(el["gate-name"], el["gate-name-error"], "");
  setFieldError(el["join-code"], el["join-error"], "");
  el["gate-error"].textContent = "";
  el["gate-error"].hidden = true;
}

function setGateTab(tab, { focus = false } = {}) {
  gateTab = tab;
  // Entering Create without a live code (e.g. after Change room from the banner) shows a fresh one.
  if (tab === "create" && !gateCode) newGateCode();
  for (const name of TABS) {
    const selected = name === tab;
    const tabEl = el[`gate-tab-${name}`];
    tabEl.setAttribute("aria-selected", selected ? "true" : "false");
    tabEl.tabIndex = selected ? 0 : -1;
    el[`gate-panel-${name}`].hidden = !selected;
  }
  clearGateErrors();
  if (focus) el[`gate-tab-${tab}`].focus();
}

function onTabKeydown(event) {
  const i = TABS.indexOf(gateTab);
  let next = null;
  if (event.key === "ArrowRight") next = TABS[(i + 1) % TABS.length];
  else if (event.key === "ArrowLeft") next = TABS[(i - 1 + TABS.length) % TABS.length];
  else if (event.key === "Home") next = TABS[0];
  else if (event.key === "End") next = TABS[TABS.length - 1];
  if (!next || gateBusy) return;
  event.preventDefault();
  setGateTab(next, { focus: true });
}

function newGateCode() {
  gateCode = generateRoomCode();
  el["create-code"].textContent = gateCode;
  el["copy-code"].textContent = "Copy";
  clearTimeout(copiedTimer);
  copiedTimer = 0;
}

function selectCodeText() {
  const range = document.createRange();
  range.selectNodeContents(el["create-code"]);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

async function onCopyCode() {
  if (!gateCode || gateBusy) return;
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(gateCode);
      copied = true;
    }
  } catch { copied = false; }
  if (!copied) {
    selectCodeText();
    toast("Couldn't copy automatically. Select the code and copy it.");
    return;
  }
  el["copy-code"].textContent = "Copied";
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => { copiedTimer = 0; el["copy-code"].textContent = "Copy"; }, 2000);
  announce("Room code copied.");
}

async function onShareCode() {
  if (!gateCode || gateBusy) return;
  try {
    await navigator.share({ text: gateCode }); // no URL: the code stays out of links
  } catch (err) {
    if (err && err.name === "AbortError") return;
    toast("Couldn't open sharing.");
  }
}

function setGateBusy(busy) {
  gateBusy = busy;
  for (const name of TABS) {
    const cta = el[`${name}-go`];
    const labels = name === "create" ? ["Open room", "Opening microphone…"] : ["Join room", "Joining…"];
    el[`${name}-go-label`].textContent = busy ? labels[1] : labels[0];
    el[`${name}-go-spinner`].hidden = !busy;
    if (name === gateTab) {
      if (busy) { cta.setAttribute("aria-disabled", "true"); cta.setAttribute("aria-busy", "true"); }
      else { cta.removeAttribute("aria-disabled"); cta.removeAttribute("aria-busy"); }
      cta.disabled = false; // keeps focus; the submit handler ignores clicks while busy
    } else {
      cta.disabled = busy;
      cta.removeAttribute("aria-disabled");
      cta.removeAttribute("aria-busy");
    }
  }
  for (const id of ["gate-name", "gate-tab-create", "gate-tab-join", "copy-code", "share-code", "join-code"]) el[id].disabled = busy;
  if (busy) el[`${gateTab}-go`].focus(); // disabling the others must not drop focus to <body>
}

function friendlyAudioError(err) {
  const name = err && err.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "Microphone blocked. Allow it for this page in browser settings, then try again.";
  if (name === "NotFoundError" || name === "DevicesNotFoundError")
    return "No microphone found on this device.";
  if (name === "NotReadableError" || name === "TrackStartError")
    return "The microphone is busy in another app. Close it there and try again.";
  if (!navigator.mediaDevices || !window.AudioWorklet)
    return "This browser can't capture audio here. Open the page over https:// or localhost in a recent Chrome, Safari or Firefox.";
  return "Couldn't start audio: " + (err && err.message ? err.message : String(err));
}

async function loadWasm(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`couldn't load ${url} (${res.status})`);
  const { instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {});
  instance.exports.__wasm_call_ctors();
  return instance.exports;
}

async function acquireWakeLock() {
  try {
    if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
  } catch { /* not critical */ }
}

function selectJoinToken(index) {
  const ta = el["join-code"];
  const match = [...ta.value.matchAll(/[^\s\-–—_,]+/g)][index - 1];
  ta.focus();
  if (match) ta.setSelectionRange(match.index, match.index + match[0].length);
}

async function onGateSubmit(event) {
  event.preventDefault();
  if (gateBusy) return;
  el["gate-error"].hidden = true;
  el["gate-error"].textContent = "";
  const nameRes = cleanDisplayName(el["gate-name"].value);
  const join = gateTab === "join";
  const norm = join ? normalizeRoomCode(el["join-code"].value) : null;
  const codeErr = join && !norm.ok;
  // Create checks the name first; Join checks the room code first. Both errors show; focus lands on the first invalid field.
  if (!join && nameRes.tooLong) {
    setFieldError(el["gate-name"], el["gate-name-error"], NAME_TOO_LONG);
    el["gate-name"].focus();
    return;
  }
  if (codeErr) setFieldError(el["join-code"], el["join-error"], norm.error === "count" ? "Enter all 6 words." : `Word ${norm.index} isn't a room word.`);
  if (nameRes.tooLong) setFieldError(el["gate-name"], el["gate-name-error"], NAME_TOO_LONG);
  if (codeErr) {
    if (norm.error === "count") {
      const ta = el["join-code"];
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    } else selectJoinToken(norm.index);
    return;
  }
  if (nameRes.tooLong) { el["gate-name"].focus(); return; }
  let canonical;
  if (!join) {
    if (!gateCode) { newGateCode(); return; } // a failed attempt dropped it; show a fresh code
    canonical = gateCode;
  } else canonical = norm.code;
  clearGateErrors();
  const busyTab = gateTab;
  setGateBusy(true);
  let eng = null;
  try {
    // get the microphone first, while the submit still counts as a user gesture (iOS)
    eng = new AudioEngine();
    await eng.open();
    const rate = eng.sampleRate;
    const [encMod, decMod] = await Promise.all([
      loadWasm(`vendor/robusto/encoder_${rate}.wasm`),
      loadWasm(`vendor/robusto/decoder_${rate}.wasm`),
    ]);
    const { key, badge, roomId } = await deriveRoomKey(canonical);
    const nextModem = createModem({ encoder: encMod, decoder: decMod, rate, callSign: MODEM_CALLSIGN, onFrame: onDecodedFrame });
    // ---- commit: from here on nothing may fail ----
    myName = nameRes.name;
    try { localStorage.setItem(STORE_NAME, myName); } catch { /* private mode */ }
    // The code is never needed again once its key/badge/roomId are derived: drop it from memory and the page.
    gateCode = null;
    el["create-code"].textContent = "";
    el["join-code"].value = "";
    cryptoKey = key;
    roomBadge = badge;
    currentRoomId = roomId;
    const stored = loadRooms();
    messages = stored && stored.rooms[roomId] ? stored.rooms[roomId].messages : [];
    msgById.clear(); msgEls.clear();
    for (const m of messages) msgById.set(m.id, m);
    reassembler = new Reassembler(); ackQueue = []; txQueue = []; txJob = null; phase = "idle"; txResendAfterAck = false;
    rxProgress = null; sessionFailures = 0;
    lastHeardAt = 0; lastHeardName = ""; heardUnreadable = false; bannerShown = false; bannerClearedAt = 0;
    modem = nextModem;
    engine = eng;
    engine.onBlock = onMicBlock;
    engine.onTrackEnded = () => {
      if (onAir) toast("Microphone was disconnected. Reload the page to go back on air.");
    };
    onAir = true;
    setGateBusy(false);
    el["gate"].hidden = true;
    el["chat"].hidden = false;
    renderAll();
    updateTierUI();
    updatePresence();
    resizeCanvas();
    updateAirUI();
    acquireWakeLock();
    el["chat-title"].focus();
    pump();
  } catch (err) {
    if (eng) eng.close();
    forgetKeys(); // failed attempt: leave no cached derived key or room code behind
    gateCode = null;
    el["create-code"].textContent = "";
    engine = null; modem = null; cryptoKey = null; roomBadge = ""; currentRoomId = null; onAir = false;
    setGateBusy(false);
    el["gate-error"].hidden = false;
    el["gate-error"].textContent = friendlyAudioError(err);
    el[`${busyTab}-go`].focus();
  }
}

// ---------- composer, photos, voice notes ----------
function autosizeInput() {
  const input = el["msg-input"];
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 132) + "px";
}

function updateSendButton() {
  el["send-btn"].disabled = !onAir || !el["msg-input"].value.trim();
}

function onComposerSubmit(event) {
  event.preventDefault();
  if (!onAir) return;
  const input = el["msg-input"];
  const text = input.value.replace(/\s+$/, "");
  if (!text.trim()) return;
  if (utf8.encode(text).length > MAX_TOTAL) {
    toast(`That message is too long — keep it under ${MAX_TOTAL} bytes.`);
    return;
  }
  input.value = "";
  autosizeInput();
  updateSendButton();
  enqueueOutgoing({ id: newId(), dir: "out", type: "text", text, ts: Date.now(), status: "queued" });
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("couldn't read that image")); };
    img.src = url;
  });
}

async function preparePhoto(file) {
  const img = await loadImageFromFile(file);
  const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
  if (!iw || !ih) throw new Error("empty image");
  const attempts = [[420, 0.55], [360, 0.5], [320, 0.45], [288, 0.38], [256, 0.32], [224, 0.27], [192, 0.24]];
  let best = null;
  for (const [maxDim, quality] of attempts) {
    const scale = Math.min(1, maxDim / Math.max(iw, ih));
    const w = Math.max(1, Math.round(iw * scale)), h = Math.max(1, Math.round(ih * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h); // JPEG has no alpha: flatten onto white
    ctx.drawImage(img, 0, 0, w, h);
    const dataUrl = canvas.toDataURL("image/jpeg", quality);
    const byteLength = dataUrlToBytes(dataUrl).length;
    best = { dataUrl, byteLength, width: w, height: h };
    if (byteLength <= PHOTO_TARGET) break;
  }
  if (!best || best.byteLength > PHOTO_MAX) throw new Error("couldn't shrink it enough for sound");
  return best;
}

async function onPhotoPicked(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  if (file.type && !file.type.startsWith("image/")) { toast("That file isn't an image."); return; }
  try {
    const prep = await preparePhoto(file);
    if (!onAir) return;
    pendingPhoto = prep;
    el["photo-preview"].src = prep.dataUrl;
    el["photo-preview"].width = prep.width;
    el["photo-preview"].height = prep.height;
    const seconds = estimateSeconds(link.tier, prep.byteLength, wireNameBytes());
    el["photo-meta"].textContent =
      `${prep.width}×${prep.height} · ${(prep.byteLength / 1024).toFixed(1)}\u00a0KB · about ${formatSeconds(seconds).replace(/ /g, "\u00a0")} on ${TIERS[link.tier].name} (up to ${tierKbps(link.tier).toFixed(1)} kbps)`;
    el["photo-dialog"].showModal();
  } catch (err) {
    toast(`Couldn't use that photo: ${err && err.message ? err.message : "unreadable file"}`);
  }
}

function onPhotoSend() {
  if (!onAir) return;
  const prep = pendingPhoto;
  pendingPhoto = null;
  closeDialog(el["photo-dialog"]);
  if (!prep) return;
  enqueueOutgoing({
    id: newId(), dir: "out", type: "image", imageDataUrl: prep.dataUrl,
    width: prep.width, height: prep.height, size: prep.byteLength, ts: Date.now(), status: "queued",
  });
}

// ----- voice notes -----
function pickAudioMime() {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const c of candidates) {
    try { if (MediaRecorder.isTypeSupported(c)) return c; } catch { /* keep trying */ }
  }
  return "";
}

function recorderUi(recording) {
  el["composer-form"].hidden = recording;
  el["recorder"].hidden = !recording;
}

function startRecording() {
  if (!onAir || !engine || recorder) return;
  if (phase !== "idle") { toast("Let the current transmission finish, then record."); return; }
  const mimeType = pickAudioMime();
  if (!mimeType) { toast("This browser can't record audio here."); return; }
  let mediaRecorder;
  try {
    mediaRecorder = new MediaRecorder(engine.stream, { mimeType, audioBitsPerSecond: 16000 });
  } catch (err) {
    try { mediaRecorder = new MediaRecorder(engine.stream); } catch (err2) { toast("Couldn't start recording: " + err2.message); return; }
  }
  const rec = { mediaRecorder, chunks: [], startedAt: performance.now(), timer: 0, mimeType, cancelled: false, stoppedAt: 0 };
  mediaRecorder.ondataavailable = (event) => { if (event.data && event.data.size) rec.chunks.push(event.data); };
  mediaRecorder.onstop = () => { void finishRecording(rec); };
  mediaRecorder.onerror = () => { toast("Recording failed."); cancelRecording(); };
  recorder = rec;
  try { mediaRecorder.start(); } catch (err) { recorder = null; toast("Couldn't start recording: " + err.message); return; }
  recorderUi(true);
  el["rec-time"].textContent = "0:00";
  rec.timer = setInterval(() => {
    if (recorder !== rec) return;
    const elapsed = performance.now() - rec.startedAt;
    el["rec-time"].textContent = formatVoiceDuration(elapsed / 1000);
    if (elapsed >= MAX_RECORD_MS) stopRecording();
  }, 100);
  updateRecorderLive();
}

function updateRecorderLive() {
  // keep the visual timer in sync right away
  if (recorder) el["rec-time"].textContent = formatVoiceDuration((performance.now() - recorder.startedAt) / 1000);
}

function stopRecording() {
  const rec = recorder;
  if (!rec) return;
  rec.stoppedAt = performance.now();
  try { rec.mediaRecorder.stop(); } catch { /* already stopped */ }
}

function cancelRecording() {
  const rec = recorder;
  if (!rec) return;
  rec.cancelled = true;
  rec.stoppedAt = performance.now();
  try { rec.mediaRecorder.stop(); } catch { /* already stopped */ }
  recorder = null;
  clearInterval(rec.timer);
  recorderUi(false);
}

async function finishRecording(rec) {
  clearInterval(rec.timer);
  if (recorder === rec) recorder = null;
  recorderUi(false);
  if (rec.cancelled) return;
  const elapsed = (rec.stoppedAt || performance.now()) - rec.startedAt;
  const duration = Math.min(MAX_RECORD_MS, Math.max(0.2, elapsed)) / 1000;
  const baseMime = (rec.mimeType || "audio/webm").split(";")[0];
  const blob = new Blob(rec.chunks, { type: baseMime });
  if (!blob.size) { toast("Nothing was recorded."); return; }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!onAir) return;
  if (1 + bytes.length > MAX_TOTAL) {
    toast(`Voice note is too big for sound (${Math.round(bytes.length / 1024)} KB). Try a shorter one.`);
    return;
  }
  const mime = (Object.values(AUDIO_FORMATS).includes(baseMime) ? baseMime : "audio/webm");
  if (pendingVoice && pendingVoice.url) URL.revokeObjectURL(pendingVoice.url);
  const url = URL.createObjectURL(blob);
  pendingVoice = { bytes, mime, duration, byteLength: bytes.length + 1, url, audioDataUrl: bytesToDataUrl(bytes, mime) };
  el["audio-preview"].src = url;
  const seconds = estimateSeconds(link.tier, pendingVoice.byteLength, wireNameBytes());
  el["audio-meta"].textContent =
    `Voice note · ${formatVoiceDuration(duration)} · ${(pendingVoice.byteLength / 1024).toFixed(1)}\u00a0KB · about ${formatSeconds(seconds).replace(/ /g, "\u00a0")} on ${TIERS[link.tier].name} (up to ${tierKbps(link.tier).toFixed(1)} kbps)`;
  el["audio-dialog"].showModal();
}

function closeAudioDialog() {
  el["audio-preview"].pause();
  el["audio-preview"].removeAttribute("src");
  if (pendingVoice && pendingVoice.url) URL.revokeObjectURL(pendingVoice.url);
  pendingVoice = null;
  closeDialog(el["audio-dialog"]);
}

function onAudioSend() {
  if (!onAir) return;
  const prep = pendingVoice;
  if (!prep) { closeAudioDialog(); return; }
  el["audio-preview"].pause();
  el["audio-preview"].removeAttribute("src");
  if (prep.url) URL.revokeObjectURL(prep.url);
  pendingVoice = null;
  closeDialog(el["audio-dialog"]);
  enqueueOutgoing({
    id: newId(), dir: "out", type: "voice", audioDataUrl: prep.audioDataUrl, mime: prep.mime,
    duration: prep.duration, size: prep.bytes.length, ts: Date.now(), status: "queued",
  });
}

// ---------- settings ----------
function openSettings() {
  settingsOpener = document.activeElement instanceof HTMLElement ? document.activeElement : el["settings-btn"];
  el["settings-name"].value = myName;
  setFieldError(el["settings-name"], el["settings-name-error"], "");
  updateTierUI();
  updatePresence();
  el["settings-dialog"].showModal();
  el["settings-name"].focus();
}

function onSettingsSubmit(event) {
  event.preventDefault();
  const res = cleanDisplayName(el["settings-name"].value);
  if (res.tooLong) {
    setFieldError(el["settings-name"], el["settings-name-error"], NAME_TOO_LONG);
    el["settings-name"].focus();
    return;
  }
  myName = res.name;
  try { localStorage.setItem(STORE_NAME, myName); } catch { /* private mode */ }
  closeDialog(el["settings-dialog"], () => {
    if (settingsOpener && settingsOpener.isConnected) settingsOpener.focus();
    toast(myName ? "Name saved." : "Saved — you'll appear as Guest.");
  });
}

function hasStoredHistory() {
  if (messages.length) return true;
  try { return localStorage.getItem(STORE_ROOMS) !== null; } catch { return false; }
}

function onClearHistory() {
  if (!hasStoredHistory()) { toast("Nothing to clear."); return; }
  if (!window.confirm(CONFIRM_CLEAR)) return;
  stopActiveTx();
  txQueue = [];
  ackQueue = [];
  clearRx();
  messages = [];
  msgById.clear();
  reassembler = new Reassembler();
  try {
    localStorage.removeItem(STORE_ROOMS);
    localStorage.removeItem(LEGACY_HISTORY);
  } catch { /* private mode */ }
  renderAll();
  updateAirUI();
  closeDialog(el["settings-dialog"], () => toast("History cleared."));
}

// ---------- change room ----------
function changeRoom(entry) {
  cancelRecording();
  if (el["photo-dialog"].open) closeDialog(el["photo-dialog"]);
  pendingPhoto = null;
  closeAudioDialog();
  const settingsClosing = el["settings-dialog"].open;
  if (settingsClosing) closeDialog(el["settings-dialog"]);

  const inFlight = txJob ? txJob.msg : null;
  stopActiveTx();
  if (inFlight) {
    inFlight.status = "cancelled";
    updateMsgEl(inFlight);
    persistHistory(); // saved as cancelled; nothing is deleted from storage
  }
  txQueue = [];
  ackQueue = [];
  clearRx();
  if (engine) { engine.close(); engine = null; }
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  modem = null;
  onAir = false;
  cryptoKey = null;
  currentRoomId = null;
  roomBadge = "";
  forgetKeys();

  messages = [];
  msgById.clear();
  reassembler = new Reassembler();
  renderAll();

  lastHeardAt = 0; lastHeardName = ""; heardUnreadable = false; bannerShown = false; bannerClearedAt = 0; sessionFailures = 0;
  updatePresence();
  el["room-banner"].hidden = true;

  el["chat"].hidden = true;
  el["gate"].hidden = false;
  el["gate"].scrollTop = 0;
  el["gate-name"].value = myName;
  setGateBusy(false);
  if (entry === "banner") {
    el["join-code"].value = "";
    setGateTab("join");
  } else {
    newGateCode();
    setGateTab("create");
  }
  // A modal dialog blocks focus until it has closed, so land focus on the gate once Settings is gone.
  const land = () => (entry === "banner" ? el["join-code"] : el["gate-tab-create"]).focus();
  if (settingsClosing) el["settings-dialog"].addEventListener("close", land, { once: true });
  else land();
}

// ---------- init ----------
function init() {
  try { sessionStorage.removeItem(LEGACY_SESSION_PASSPHRASE); } catch { /* private mode */ }
  migrateStorage();
  myName = loadName();
  el["gate-name"].value = myName;
  newGateCode();
  if (typeof navigator.share === "function") el["share-code"].hidden = false;
  setGateTab("create");

  const savedTier = loadJSON(STORE_TIER, null);
  link = new LinkTier(
    savedTier && Number.isInteger(savedTier.tier) ? savedTier.tier : undefined,
    savedTier && Number.isInteger(savedTier.streak) ? savedTier.streak : 0,
    savedTier && Number.isInteger(savedTier.cooldown) ? savedTier.cooldown : 0,
  );

  renderAll();
  updateTierUI();
  updatePresence();
  dialogPlayer = wirePlayer(el["audio-player"], el["audio-preview"], 0);
  bindEvents();
  resizeCanvas();
  requestAnimationFrame(airLoop);
}

function bindEvents() {
  el["gate-form"].addEventListener("submit", onGateSubmit);
  el["gate-name"].addEventListener("input", () => setFieldError(el["gate-name"], el["gate-name-error"], ""));
  el["gate-name"].addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      el["gate-form"].requestSubmit();
    }
  });
  el["join-code"].addEventListener("input", () => setFieldError(el["join-code"], el["join-error"], ""));
  el["join-code"].addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      el["gate-form"].requestSubmit();
    }
  });
  el["gate-tabs"].addEventListener("keydown", onTabKeydown);
  el["gate-tab-create"].addEventListener("click", () => { if (!gateBusy) setGateTab("create"); });
  el["gate-tab-join"].addEventListener("click", () => { if (!gateBusy) setGateTab("join"); });
  el["copy-code"].addEventListener("click", onCopyCode);
  el["share-code"].addEventListener("click", onShareCode);

  el["composer-form"].addEventListener("submit", onComposerSubmit);
  el["msg-input"].addEventListener("input", () => { autosizeInput(); updateSendButton(); });
  el["msg-input"].addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      el["composer-form"].requestSubmit();
    }
  });
  el["attach-btn"].addEventListener("click", () => el["photo-input"].click());
  el["record-btn"].addEventListener("click", startRecording);
  el["rec-stop"].addEventListener("click", stopRecording);
  el["rec-cancel"].addEventListener("click", cancelRecording);
  el["photo-input"].addEventListener("change", onPhotoPicked);
  el["photo-cancel"].addEventListener("click", () => { pendingPhoto = null; closeDialog(el["photo-dialog"]); });
  el["photo-dialog"].addEventListener("cancel", (event) => { // Esc: animate the close
    event.preventDefault();
    pendingPhoto = null;
    closeDialog(el["photo-dialog"]);
  });
  el["photo-send"].addEventListener("click", onPhotoSend);
  el["audio-cancel"].addEventListener("click", closeAudioDialog);
  el["audio-send"].addEventListener("click", onAudioSend);
  el["audio-dialog"].addEventListener("cancel", (event) => { event.preventDefault(); closeAudioDialog(); }); // Esc
  el["audio-dialog"].addEventListener("close", () => { if (dialogPlayer) dialogPlayer.reset(); });
  el["settings-btn"].addEventListener("click", openSettings);
  el["tier-chip"].addEventListener("click", openSettings);
  el["settings-close"].addEventListener("click", () => closeDialog(el["settings-dialog"]));
  el["settings-dialog"].addEventListener("cancel", (event) => { // Esc discards edits
    event.preventDefault();
    closeDialog(el["settings-dialog"]);
  });
  el["settings-form"].addEventListener("submit", onSettingsSubmit);
  el["settings-name"].addEventListener("input", () => setFieldError(el["settings-name"], el["settings-name-error"], ""));
  el["settings-change-room"].addEventListener("click", () => changeRoom("settings"));
  el["banner-change-room"].addEventListener("click", () => changeRoom("banner"));
  el["clear-history"].addEventListener("click", onClearHistory);
  window.addEventListener("resize", resizeCanvas);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && onAir) acquireWakeLock();
  });
}

init();
