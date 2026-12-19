// Humgram app: chat UI, air strip, encrypted TX/RX orchestration, voice notes, persistence.
import { AudioEngine } from "./audio.js";
import { createModem, sanitizeCallSign, MODEM_CALLSIGN } from "./modem.js";
import { deriveKey, seal, open as openSealed, MIN_PASSPHRASE } from "./crypto.js";
import {
  TYPE, TIERS, MAX_TOTAL, RECEIPT_MODE, RECEIPT_CAPACITY, RECEIPT_TIMEOUT_MS,
  AUDIO_FORMATS, audioFormatForMime, buildDataFrame, buildReceipt, parseInner,
  Reassembler, OutgoingJob, LinkTier, estimateSeconds, tierKbps, formatSeconds, formatVoiceDuration,
} from "./protocol.js";

const STORE_HISTORY = "humgram.v2.history";
const STORE_CALLSIGN = "humgram.v2.callSign";
const STORE_TIER = "humgram.v2.tier";
const SESSION_PASSPHRASE = "humgram.v2.passphrase";
const PHOTO_TARGET = 16000; // bytes: aim for a photo whose airtime stays reasonable on Fast
const PHOTO_MAX = 48000;
const MAX_HISTORY = 400;
const MAX_RECORD_MS = 15000; // longest voice note; ~15 s of 16 kbps Opus ≈ 30 KB

const $ = (id) => document.getElementById(id);
const el = {};
for (const id of [
  "gate", "gate-form", "gate-call-sign", "gate-passphrase", "gate-go", "gate-go-label", "gate-go-spinner", "gate-error",
  "chat", "tier-chip", "tier-bars", "tier-name", "tier-rate", "settings-btn",
  "status-dot", "status-text", "me-chip", "cipher-chip", "air", "air-canvas", "air-label", "air-detail",
  "air-progress", "air-progress-bar", "messages", "empty", "message-list",
  "composer-form", "attach-btn", "record-btn", "photo-input", "msg-input", "send-btn", "toast",
  "recorder", "rec-cancel", "rec-stop", "rec-time",
  "photo-dialog", "photo-preview", "photo-meta", "photo-cancel", "photo-send",
  "audio-dialog", "audio-preview", "audio-meta", "audio-cancel", "audio-send",
  "settings-dialog", "settings-form", "settings-call-sign", "settings-close", "settings-passphrase", "passphrase-apply",
  "clear-history", "link-facts-text",
]) el[id] = $(id);

// ---------- state ----------
let engine = null;
let modem = null;
let onAir = false;
let gateBusy = false;
let myCallSign = "";
let cryptoKey = null;
let link = new LinkTier();
let messages = [];
const msgById = new Map();
const msgEls = new Map();
let reassembler = new Reassembler();
let ackQueue = [];          // { msgId, nextExpected } receipts waiting to play
let rxProgress = null;      // { msgId, received, total, sender }
let txQueue = [];           // outgoing messages waiting for the air
let txJob = null;           // { msg, job: OutgoingJob, current: { chunkIdx, chunkCount, startedAt, duration } }
let phase = "idle";         // idle | tx | tx-wait | ack-tx
let ackTimer = 0;
let txResendAfterAck = false;
let pendingPhoto = null;
let pendingVoice = null;
let recorder = null;        // { mediaRecorder, chunks, startedAt, timer, mimeType, cancelled }
let toastTimer = 0;
let storageWarned = false;
let unreadableAt = 0;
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

function randomCallSign() {
  const words = ["WREN", "KITE", "DUNE", "FERN", "ORCA", "LARK", "MOTH", "TIDE", "ECHO", "ISLE", "PINE", "ROBIN", "GALE", "HARE"];
  return `${words[Math.floor(Math.random() * words.length)]}-${Math.floor(Math.random() * 90) + 10}`;
}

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

function formatTime(ts) {
  try { return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
  catch { return ""; }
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
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 3800);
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
  lock: svg(`<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/>`),
};

// ---------- message rendering ----------
function statusSpec(msg) {
  switch (msg.status) {
    case "queued": return { icon: "clock", text: "Queued", cls: "" };
    case "sending": {
      const c = txJob && txJob.msg === msg ? txJob.current : null;
      return { icon: "spinner", text: c ? `Sending ${c.chunkIdx + 1}/${c.chunkCount}` : "Sending", cls: "" };
    }
    case "waiting": return { icon: "clock", text: "Awaiting receipt", cls: "" };
    case "delivered": return { icon: "check2", text: "Delivered", cls: "status--delivered" };
    case "failed": return { icon: "alert", text: "Not received", cls: "status--failed" };
    default: return { icon: "clock", text: "", cls: "" };
  }
}

function syncBubble(msg, bubble) {
  bubble.classList.toggle("bubble--failed", msg.status === "failed");
  const st = bubble.querySelector(".status");
  if (st) {
    const spec = statusSpec(msg);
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
    text.textContent = spec.text;
    st.append(text);
  }
  let retry = bubble.querySelector(".retry");
  if (msg.status === "failed") {
    if (!retry) {
      retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry";
      retry.setAttribute("aria-label", msg.type === "text" ? "Retry sending message" : "Retry sending media");
      retry.innerHTML = ICONS.retry;
      const label = document.createElement("span");
      label.textContent = "Retry";
      retry.append(label);
      retry.addEventListener("click", () => retryMessage(msg));
      bubble.append(retry);
    }
  } else if (retry) {
    retry.remove();
  }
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
  const audio = document.createElement("audio");
  audio.className = "voice__audio";
  audio.controls = true;
  audio.preload = "metadata";
  audio.src = msg.audioDataUrl;
  audio.setAttribute("aria-label", msg.dir === "in" ? `Voice note from ${msg.sender || "the other device"}` : "Voice note you sent");
  wrap.append(label, audio);
  return wrap;
}

function buildMessageEl(msg) {
  const li = document.createElement("li");
  li.className = `msg ${msg.dir === "out" ? "msg--out" : "msg--in"}`;
  li.dataset.id = String(msg.id);
  const bubble = document.createElement("article");
  bubble.className = `bubble ${msg.dir === "out" ? "bubble--out" : "bubble--in"}`;

  if (msg.dir === "in") {
    const sender = document.createElement("div");
    sender.className = "bubble__sender";
    sender.textContent = msg.sender || "UNKNOWN";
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
    const st = document.createElement("span");
    st.className = "status";
    meta.append(st);
  }
  const time = document.createElement("time");
  time.dateTime = new Date(msg.ts).toISOString();
  time.textContent = formatTime(msg.ts);
  meta.append(time);
  bubble.append(meta);
  syncBubble(msg, bubble);
  li.append(bubble);
  return li;
}

function appendMessageEl(msg) {
  if (msgEls.has(msg.id)) return;
  const li = buildMessageEl(msg);
  msgEls.set(msg.id, li);
  el["message-list"].append(li);
}

function updateMsgEl(msg) {
  const li = msgEls.get(msg.id);
  if (!li) return;
  syncBubble(msg, li.firstElementChild);
}

function renderAll() {
  el["message-list"].textContent = "";
  msgEls.clear();
  for (const msg of messages) appendMessageEl(msg);
  el.empty.hidden = messages.length > 0;
  scrollToBottom();
}

function scrollToBottom() {
  requestAnimationFrame(() => { el.messages.scrollTop = el.messages.scrollHeight; });
}

function persistHistory() {
  if (saveJSON(STORE_HISTORY, messages) || storageWarned) return;
  storageWarned = true;
  toast("Couldn't save chat history — this browser's storage is full.");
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
  if (msg.status !== "failed" || !onAir) return;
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
  el["tier-chip"].setAttribute("aria-label", `Link speed: ${t.name}, ${t.detail}, up to ${kbps} kilobits per second. Opens settings.`);
  el["link-facts-text"].textContent =
    `Now: ${t.name} — ${t.detail}, up to about ${kbps} kbps peak with receipts included. ` +
    `The link starts at Fast, climbs one tier after two clean sends in a row (Turbo, then Ludicrous on a very clean link), ` +
    `and steps down when a send gets no receipt. Every frame is sealed with AES-256-GCM; ` +
    `text, photos and voice notes all travel inside that.`;
}

// ---------- encrypted frame pipeline ----------
function noteUnreadable() {
  const now = Date.now();
  if (now - unreadableAt < 8000) return;
  unreadableAt = now;
  toast("Heard a message that wouldn't open — both devices need the same passphrase.");
}

function onDecodedFrame(info) {
  frameQueue = frameQueue.then(() => handleDecoded(info)).catch((err) => console.error("frame", err));
}

async function handleDecoded({ bytes }) {
  if (!cryptoKey) return;
  const plain = await openSealed(cryptoKey, bytes, bytes.length);
  if (!plain) { noteUnreadable(); return; }
  const frame = parseInner(plain);
  if (!frame) return;
  if (frame.type === TYPE.RECEIPT) { handleReceipt(frame); return; }
  const known = msgById.get(frame.msgId);
  if (known && known.dir === "out") return; // our own frame echoed back
  processIncoming(frame);
}

function processIncoming(frame) {
  const res = reassembler.add(frame);
  const sender = frame.name || "UNKNOWN";
  if (res.complete) {
    rxProgress = null;
    deliverIncoming(frame.msgId, res, sender);
  } else {
    const p = reassembler.progress(frame.msgId);
    if (p && p.next > 0) rxProgress = { msgId: frame.msgId, received: p.next, total: p.chunkCount, sender };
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
      job: new OutgoingJob({ msgId: msg.id, type: messageTypeCode(msg), payload, name: myCallSign, tierIndex: link.tier }),
      current: null,
    };
    txResendAfterAck = false;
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
    txJob = null; phase = "idle";
    engine.setMuted(false);
    msg.status = "failed"; updateMsgEl(msg); persistHistory();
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
  clearTimeout(ackTimer); ackTimer = 0;
  engine.setMuted(false);
  txJob = null; phase = "idle";
  msg.status = "delivered";
  updateMsgEl(msg);
  persistHistory();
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
  clearTimeout(ackTimer); ackTimer = 0;
  engine.setMuted(false);
  txJob = null; phase = "idle";
  msg.status = "failed";
  updateMsgEl(msg);
  persistHistory();
  link.onFailed();
  persistTier();
  updateTierUI();
  toast("No receipt came back. Check the other device is listening, then tap Retry.");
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
  el["air-progress-bar"].style.width = `${Math.round(Math.min(1, elapsed / c.duration) * 100)}%`;
}

function airLoop(ts) {
  requestAnimationFrame(airLoop);
  if (!onAir || document.hidden || reduceMotion.matches) return;
  if (ts - airLastPush >= 42) {
    airLastPush = ts;
    const tx = playingValue();
    if (tx !== null) pushAir(0.15 + 0.85 * tx);
    else { pushAir(Math.min(1, airMicPeak / 0.2)); airMicPeak *= 0.5; }
  }
  tickTxAir();
  drawAir();
}

function updateAirUI() {
  if (!onAir) return;
  let label = "LISTENING", detail = "waiting for a message";
  let dotClass = "dot dot--live", status = "On air · listening", progress = null;

  if (phase === "tx" && txJob && txJob.current) {
    const c = txJob.current;
    const elapsed = Math.max(0, engine.ctx.currentTime - c.startedAt);
    label = "TRANSMITTING";
    detail = `chunk ${c.chunkIdx + 1}/${c.chunkCount} · ${Math.max(0, c.duration - elapsed).toFixed(1)} s left`;
    progress = Math.min(1, elapsed / c.duration);
    dotClass = "dot dot--busy";
    status = "Transmitting — microphone paused";
  } else if (phase === "tx-wait") {
    label = "WAITING"; detail = "for the other side to answer";
    dotClass = "dot dot--busy"; status = "Waiting for receipt";
  } else if (phase === "ack-tx") {
    label = "RECEIPT"; detail = "confirming delivery";
    dotClass = "dot dot--busy"; status = "Confirming receipt";
  } else if (rxProgress) {
    label = "RECEIVING";
    detail = `from ${rxProgress.sender} · chunk ${rxProgress.received}/${rxProgress.total}`;
    progress = Math.min(1, rxProgress.received / rxProgress.total);
    dotClass = "dot dot--busy"; status = "Receiving a message…";
  } else if (txJob) {
    label = "TRANSMITTING"; detail = "preparing the next chunk";
    dotClass = "dot dot--busy"; status = "Transmitting — microphone paused";
  }

  el["air-label"].textContent = label;
  el["air-detail"].textContent = detail;
  el["status-dot"].className = dotClass;
  el["status-text"].textContent = status;
  if (progress === null) el["air-progress"].hidden = true;
  else {
    el["air-progress"].hidden = false;
    el["air-progress-bar"].style.width = `${Math.round(progress * 100)}%`;
  }
  refreshStaticAir();
}

// ---------- gate / start ----------
function setGateError(text) {
  el["gate-error"].textContent = text || "";
  el["gate-error"].hidden = !text;
}

function setGateBusy(busy) {
  gateBusy = busy;
  el["gate-go"].disabled = busy;
  el["gate-go-label"].textContent = busy ? "Tuning the modem…" : "Go on air";
  el["gate-go-spinner"].hidden = !busy;
}

function friendlyAudioError(err) {
  const name = err && err.name;
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError")
    return "Microphone access is blocked. Allow the microphone for this page in your browser settings, then try again.";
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

async function onGoOnAir(event) {
  event.preventDefault();
  if (gateBusy) return;
  const name = sanitizeCallSign(el["gate-call-sign"].value, "");
  if (!name) {
    setGateError("Pick a call sign first — letters, numbers, spaces or dashes.");
    el["gate-call-sign"].focus();
    return;
  }
  const passphrase = el["gate-passphrase"].value;
  if (passphrase.length < MIN_PASSPHRASE) {
    setGateError(`The passphrase needs at least ${MIN_PASSPHRASE} characters. Both devices must use the same one.`);
    el["gate-passphrase"].focus();
    return;
  }
  setGateError("");
  setGateBusy(true);
  let eng = null;
  try {
    // get the microphone first, while the click still counts as a user gesture (iOS)
    eng = new AudioEngine();
    await eng.open();
    const rate = eng.sampleRate;
    const [encMod, decMod] = await Promise.all([
      loadWasm(`vendor/robusto/encoder_${rate}.wasm`),
      loadWasm(`vendor/robusto/decoder_${rate}.wasm`),
    ]);
    const key = await deriveKey(passphrase);
    myCallSign = name;
    cryptoKey = key;
    try { localStorage.setItem(STORE_CALLSIGN, myCallSign); } catch { /* private mode */ }
    try { sessionStorage.setItem(SESSION_PASSPHRASE, passphrase); } catch { /* private mode */ }
    modem = createModem({ encoder: encMod, decoder: decMod, rate, callSign: MODEM_CALLSIGN, onFrame: onDecodedFrame });
    engine = eng;
    engine.onBlock = onMicBlock;
    engine.onTrackEnded = () => {
      if (onAir) toast("Microphone was disconnected. Reload the page to go back on air.");
    };
    onAir = true;
    el["me-chip"].textContent = myCallSign;
    el["gate"].hidden = true;
    el["chat"].hidden = false;
    resizeCanvas();
    updateTierUI();
    updateAirUI();
    acquireWakeLock();
    toast("On air, and sealed — keep this screen open while listening.");
    pump();
  } catch (err) {
    if (eng) eng.close();
    engine = null; modem = null; cryptoKey = null; onAir = false;
    setGateError(friendlyAudioError(err));
    setGateBusy(false);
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
    pendingPhoto = prep;
    el["photo-preview"].src = prep.dataUrl;
    el["photo-preview"].width = prep.width;
    el["photo-preview"].height = prep.height;
    const seconds = estimateSeconds(link.tier, prep.byteLength, myCallSign.length);
    el["photo-meta"].textContent =
      `${prep.width}×${prep.height} · ${(prep.byteLength / 1024).toFixed(1)} KB · about ${formatSeconds(seconds)} on ${TIERS[link.tier].name} (up to ${tierKbps(link.tier).toFixed(1)} kbps)`;
    el["photo-dialog"].showModal();
  } catch (err) {
    toast(`Couldn't use that photo: ${err && err.message ? err.message : "unreadable file"}`);
  }
}

function onPhotoSend() {
  const prep = pendingPhoto;
  pendingPhoto = null;
  el["photo-dialog"].close();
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
  if (1 + bytes.length > MAX_TOTAL) {
    toast(`Voice note is too big for sound (${Math.round(bytes.length / 1024)} KB). Try a shorter one.`);
    return;
  }
  const mime = (Object.values(AUDIO_FORMATS).includes(baseMime) ? baseMime : "audio/webm");
  if (pendingVoice && pendingVoice.url) URL.revokeObjectURL(pendingVoice.url);
  const url = URL.createObjectURL(blob);
  pendingVoice = { bytes, mime, duration, byteLength: bytes.length + 1, url, audioDataUrl: bytesToDataUrl(bytes, mime) };
  el["audio-preview"].src = url;
  const seconds = estimateSeconds(link.tier, pendingVoice.byteLength, myCallSign.length);
  el["audio-meta"].textContent =
    `Voice note · ${formatVoiceDuration(duration)} · ${(pendingVoice.byteLength / 1024).toFixed(1)} KB · about ${formatSeconds(seconds)} on ${TIERS[link.tier].name} (up to ${tierKbps(link.tier).toFixed(1)} kbps)`;
  el["audio-dialog"].showModal();
}

function closeAudioDialog() {
  el["audio-dialog"].close();
  el["audio-preview"].pause();
  el["audio-preview"].removeAttribute("src");
  if (pendingVoice && pendingVoice.url) URL.revokeObjectURL(pendingVoice.url);
  pendingVoice = null;
}

function onAudioSend() {
  const prep = pendingVoice;
  if (!prep) { closeAudioDialog(); return; }
  el["audio-dialog"].close();
  el["audio-preview"].pause();
  el["audio-preview"].removeAttribute("src");
  if (prep.url) URL.revokeObjectURL(prep.url);
  pendingVoice = null;
  enqueueOutgoing({
    id: newId(), dir: "out", type: "voice", audioDataUrl: prep.audioDataUrl, mime: prep.mime,
    duration: prep.duration, size: prep.bytes.length, ts: Date.now(), status: "queued",
  });
}

// ---------- settings ----------
function openSettings() {
  el["settings-call-sign"].value = myCallSign;
  el["settings-passphrase"].value = "";
  updateTierUI();
  el["settings-dialog"].showModal();
}

function onSettingsSubmit(event) {
  event.preventDefault();
  const cleaned = sanitizeCallSign(el["settings-call-sign"].value, "");
  if (!cleaned) {
    toast("A call sign needs at least one letter or number.");
    el["settings-call-sign"].focus();
    return;
  }
  myCallSign = cleaned;
  try { localStorage.setItem(STORE_CALLSIGN, myCallSign); } catch { /* private mode */ }
  el["me-chip"].textContent = myCallSign;
  el["settings-dialog"].close();
  toast(`Call sign saved: ${myCallSign}`);
}

async function onPassphraseApply() {
  const input = el["settings-passphrase"];
  const passphrase = input.value;
  if (passphrase.length < MIN_PASSPHRASE) {
    toast(`A passphrase needs at least ${MIN_PASSPHRASE} characters.`);
    input.focus();
    return;
  }
  el["passphrase-apply"].disabled = true;
  try {
    const key = await deriveKey(passphrase);
    cryptoKey = key;
    try { sessionStorage.setItem(SESSION_PASSPHRASE, passphrase); } catch { /* private mode */ }
    input.value = "";
    toast("Passphrase updated — the other device must use the same one.");
  } catch {
    toast("Couldn't derive a key from that passphrase.");
  } finally {
    el["passphrase-apply"].disabled = false;
  }
}

function onClearHistory() {
  if (!messages.length) { toast("Nothing to clear."); return; }
  if (!window.confirm("Erase all messages and media from this device?")) return;
  messages = [];
  msgById.clear();
  txQueue = [];
  reassembler = new Reassembler();
  rxProgress = null;
  try { localStorage.removeItem(STORE_HISTORY); } catch { /* ignore */ }
  renderAll();
  if (el["settings-dialog"].open) el["settings-dialog"].close();
  toast("History cleared.");
}

// ---------- init ----------
function init() {
  let stored = "";
  try { stored = localStorage.getItem(STORE_CALLSIGN) || ""; } catch { /* private mode */ }
  myCallSign = sanitizeCallSign(stored, "") || randomCallSign();
  try { localStorage.setItem(STORE_CALLSIGN, myCallSign); } catch { /* private mode */ }
  try {
    const savedPass = sessionStorage.getItem(SESSION_PASSPHRASE);
    if (savedPass) el["gate-passphrase"].value = savedPass;
  } catch { /* private mode */ }

  const savedTier = loadJSON(STORE_TIER, null);
  link = new LinkTier(
    savedTier && Number.isInteger(savedTier.tier) ? savedTier.tier : undefined,
    savedTier && Number.isInteger(savedTier.streak) ? savedTier.streak : 0,
    savedTier && Number.isInteger(savedTier.cooldown) ? savedTier.cooldown : 0,
  );

  const savedHistory = loadJSON(STORE_HISTORY, []);
  if (Array.isArray(savedHistory)) {
    for (const msg of savedHistory.slice(-MAX_HISTORY)) {
      if (!msg || typeof msg.id !== "number" || !msg.type || !msg.dir) continue;
      if (msg.dir === "out" && ["queued", "sending", "waiting"].includes(msg.status)) msg.status = "failed";
      messages.push(msg);
      msgById.set(msg.id, msg);
    }
  }

  el["gate-call-sign"].value = myCallSign;
  renderAll();
  updateTierUI();
  bindEvents();
  resizeCanvas();
  requestAnimationFrame(airLoop);
}

function bindEvents() {
  el["gate-form"].addEventListener("submit", onGoOnAir);
  el["gate-call-sign"].addEventListener("input", () => setGateError(""));
  el["gate-passphrase"].addEventListener("input", () => setGateError(""));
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
  el["photo-cancel"].addEventListener("click", () => { pendingPhoto = null; el["photo-dialog"].close(); });
  el["photo-send"].addEventListener("click", onPhotoSend);
  el["audio-cancel"].addEventListener("click", closeAudioDialog);
  el["audio-send"].addEventListener("click", onAudioSend);
  el["audio-dialog"].addEventListener("cancel", () => { pendingVoice = null; }); // Esc
  el["settings-btn"].addEventListener("click", openSettings);
  el["tier-chip"].addEventListener("click", openSettings);
  el["settings-close"].addEventListener("click", () => el["settings-dialog"].close());
  el["settings-form"].addEventListener("submit", onSettingsSubmit);
  el["passphrase-apply"].addEventListener("click", onPassphraseApply);
  el["clear-history"].addEventListener("click", onClearHistory);
  window.addEventListener("resize", resizeCanvas);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && onAir) acquireWakeLock();
  });
}

init();
