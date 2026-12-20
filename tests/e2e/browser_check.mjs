// Browser end-to-end check for Humgram v0.2 rooms. Feeds Chromium a WAV fixture of real encrypted frames (text,
// photo, voice note) sealed for the TEST_CODE room, drives the UI with Playwright (gate tabs, join, send + cancel,
// recording, settings, clear history, change room, reload), and saves screenshots + report.json.
// Then runs the high-risk sections in fresh contexts: wrong-room/unreadable state + banner Change room, the real
// no-reply failure ladder, persistence edges (LRU, legacy migration, storage full), cancel-while-waiting + queue,
// and Create-room mic-blocked retry.
// Usage: NODE_PATH=$(npm root -g) node tests/e2e/browser_check.mjs [--out DIR] [--base URL]
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createModem, MODEM_CALLSIGN } from "../../js/modem.js";
import { deriveRoomKey, seal } from "../../js/crypto.js";
import { TYPE, TIERS, tierKbps, planMessage, buildDataFrame } from "../../js/protocol.js";
import { WORDLIST, normalizeRoomCode } from "../../js/rooms.js";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..", "..");
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const BASE = opt("base", process.env.HUMGRAM_URL || "http://127.0.0.1:8123/");
const OUT = path.resolve(opt("out", path.join(here, "out")));
fs.mkdirSync(OUT, { recursive: true });

let RATE = 48000; // set to this machine's AudioContext rate before fixtures are built
const TEST_CODE = "abandon ability able about above absent"; // canonical 6 BIP-39 words
const TEXT = "Hello from the air! This text rode in on sound.";
const TEXT_ID = 4242;
const PHOTO_ID = 4343;
const VOICE_ID = 4444;
const PEER = "WREN-27";
const ME = "KITE-31";
const TIER = 3; // fixtures are encoded at Turbo; the app starts at Fast and decodes whatever mode arrives
const NAME_TOO_LONG = "That name is too long. Shorten it and try again.";
const UNREADABLE = "Heard the other phone, can't open its messages — different rooms?";
const utf8 = new TextEncoder();

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`); };

function instantiate(wasmBytes) {
  const exports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes)).exports;
  exports.__wasm_call_ctors();
  return exports;
}
let fixtureModem = null;
async function makeFixtureModem() {
  fixtureModem = createModem({
    encoder: instantiate(fs.readFileSync(path.join(root, "vendor/robusto", `encoder_${RATE}.wasm`))),
    decoder: instantiate(fs.readFileSync(path.join(root, "vendor/robusto", `decoder_${RATE}.wasm`))),
    rate: RATE, callSign: MODEM_CALLSIGN, onFrame: () => {},
  });
}

function writeWav16(file, samples, rate = RATE) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write("RIFF", 0); data.writeUInt32LE(36 + samples.length * 2, 4); data.write("WAVE", 8);
  data.write("fmt ", 12); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, data);
}

// A tiny PCM WAV voice note (two-tone chirp) so the received audio bubble has something real to play.
function makeVoiceWav() {
  const rate = 8000, seconds = 0.3, n = Math.round(rate * seconds);
  const bytes = new Uint8Array(44 + n * 2);
  const v = new DataView(bytes.buffer);
  const text = (pos, s) => { for (let i = 0; i < s.length; i++) bytes[pos + i] = s.charCodeAt(i); };
  text(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); text(8, "WAVE"); text(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const t = i / rate, f = 440 + 220 * (t / seconds);
    const env = Math.sin(Math.PI * i / n);
    v.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * f * t) * env * 0.35 * 32767), true);
  }
  return bytes;
}

// Fake microphone for every page in this run: audio getUserMedia returns a MediaStream fed by the given WAV
// fixture. Optional test instrumentation: pin the first outgoing msgId (the app's newId() gets a Uint32Array(1)
// from crypto.getRandomValues), reject the first audio request with NotAllowedError, and record each
// SubtleCrypto.decrypt call (every received frame is opened there) so tests can see when a frame was decoded.
function micInit({ wavUrl, rate, loop, forceId, blockFirst }) {
  window.__gumCalls = 0;
  window.__decrypts = [];
  window.__fixtureStart = 0;
  if (forceId) {
    const origRand = crypto.getRandomValues.bind(crypto);
    let pinned = false;
    crypto.getRandomValues = (arr) => {
      origRand(arr);
      if (!pinned && arr instanceof Uint32Array && arr.length === 1) { pinned = true; arr[0] = forceId; }
      return arr;
    };
  }
  if (window.SubtleCrypto) {
    const origDecrypt = SubtleCrypto.prototype.decrypt;
    SubtleCrypto.prototype.decrypt = function (...args) {
      const rec = { t: performance.now(), ok: null };
      window.__decrypts.push(rec);
      try {
        return origDecrypt.apply(this, args).then((r) => { rec.ok = true; return r; }, (e) => { rec.ok = false; throw e; });
      } catch (e) { rec.ok = false; throw e; }
    };
  }
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let streamPromise = null;
  async function openFixtureMic() {
    const ctx = new AudioContext().sampleRate === rate ? new AudioContext() : new AudioContext({ sampleRate: rate });
    const data = await (await fetch(wavUrl)).arrayBuffer();
    const buffer = await ctx.decodeAudioData(data);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    const dest = ctx.createMediaStreamDestination();
    source.connect(dest);
    await ctx.resume().catch(() => {});
    source.start();
    window.__fixtureStart = performance.now();
    return dest.stream;
  }
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (constraints && constraints.audio) {
      window.__gumCalls++;
      if (blockFirst && window.__gumCalls === 1) throw new DOMException("Permission denied", "NotAllowedError");
      if (!streamPromise) streamPromise = openFixtureMic();
      return streamPromise;
    }
    return original(constraints);
  };
}

async function probeBrowser() {
  // One quick headless render to get a real photo-like JPEG for the fixture, plus this machine's AudioContext rate.
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 360, height: 250 } });
  const defaultRate = await page.evaluate(() => new AudioContext().sampleRate);
  await page.setContent(`<body style="margin:0;height:250px;background:
    radial-gradient(circle at 70% 25%, #ffd166 0 18%, transparent 19%),
    repeating-linear-gradient(115deg, #0b5f4a 0 22px, #0e7a5f 22px 44px), #0b5f4a;
    font: 700 26px/1.2 system-ui; color:#f0fff7; display:grid; place-items:end start; padding:16px; box-sizing:border-box">
    <span style="background:rgba(8,22,17,.55);padding:6px 10px;border-radius:10px">sunset over the bay</span></body>`);
  for (const quality of [55, 45, 35, 25, 15]) {
    const buf = await page.screenshot({ type: "jpeg", quality });
    if (buf.length <= 9000) { await browser.close(); return { jpeg: buf, defaultRate }; }
  }
  await browser.close();
  throw new Error("couldn't make a small enough jpeg");
}

// Seals and encodes one message (already split into chunks) the way the app would.
async function encodeMessage(key, { msgId, type, payload, name }) {
  const plan = planMessage(TIER, payload.length, utf8.encode(name).length);
  const out = [];
  for (const c of plan.chunks) {
    const inner = buildDataFrame({
      type, msgId, chunkIdx: c.index, chunkCount: c.count, totalLen: payload.length, name,
      data: payload.subarray(c.offset, c.offset + c.length),
    }, c.ctLen);
    const wire = await seal(key, inner, c.capacity);
    const tx = fixtureModem.encode(c.mode, wire);
    out.push({ tx, mode: c.mode, duration: tx.samples.length / RATE });
  }
  return { plan, chunks: out };
}

async function buildFixture(jpeg, key) {
  const silence = (s) => new Float32Array(Math.round(s * RATE));
  const textBytes = utf8.encode(TEXT);
  const text = await encodeMessage(key, { msgId: TEXT_ID, type: TYPE.TEXT, payload: textBytes, name: PEER });
  const photo = await encodeMessage(key, { msgId: PHOTO_ID, type: TYPE.PHOTO, payload: jpeg, name: PEER });
  const wav = makeVoiceWav();
  const voicePayload = new Uint8Array(1 + wav.length);
  voicePayload[0] = 4; // wav format code
  voicePayload.set(wav, 1);
  const voice = await encodeMessage(key, { msgId: VOICE_ID, type: TYPE.VOICE, payload: voicePayload, name: PEER });

  // Gap between frames: the decoder lags ~0.55 s, the app's sealed receipt playback takes ~1.2 s;
  // 2.2 s keeps the next frame clear of the receiver's self-mute window.
  const GAP = 2.2;
  const one = [];
  one.push(silence(0.6));
  one.push(text.chunks[0].tx.samples, silence(GAP));
  for (const c of photo.chunks) one.push(c.tx.samples, silence(GAP));
  for (const c of voice.chunks) one.push(c.tx.samples, silence(GAP));
  one.push(silence(1.2));
  const total = one.reduce((s, a) => s + a.length, 0);
  const samples = new Float32Array(total * 2);
  let pos = 0;
  for (let loop = 0; loop < 2; loop++) for (const a of one) { samples.set(a, pos); pos += a.length; }
  return {
    samples, seconds: samples.length / RATE,
    textChunks: text.chunks.length, photoChunks: photo.chunks.length, voiceChunks: voice.chunks.length,
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "humgram-e2e-"));
const probe = await probeBrowser();
RATE = [44100, 48000].includes(probe.defaultRate) ? probe.defaultRate : 48000;
await makeFixtureModem();
const jpeg = probe.jpeg;
const jpegPath = path.join(tmpDir, "photo.jpg");
fs.writeFileSync(jpegPath, jpeg);
const roomKey = await deriveRoomKey(TEST_CODE); // same 600k KDF the browser uses
const ROOM_BADGE = roomKey.badge;
const ROOM_ID = roomKey.roomId;
const fixture = await buildFixture(jpeg, roomKey.key);
const wavPath = path.join(OUT, "fake-mic.wav"); // inside the served tree so the page can fetch it
writeWav16(wavPath, fixture.samples);
console.log(`fixture: rate ${RATE} Hz, jpeg ${jpeg.length} B, chunks text/photo/voice ${fixture.textChunks}/${fixture.photoChunks}/${fixture.voiceChunks}, wav ${fixture.seconds.toFixed(1)} s, badge ${ROOM_BADGE}`);

// ---------- extra fixtures for the high-risk sections (served from tests/e2e/out, deleted after the run) ----------
const sil = (s) => new Float32Array(Math.round(s * RATE));
function concatSamples(parts) {
  const out = new Float32Array(parts.reduce((s, a) => s + a.length, 0));
  let pos = 0;
  for (const a of parts) { out.set(a, pos); pos += a.length; }
  return out;
}
const OTHER_CODE = "ability able about above absent absorb"; // a valid room code that differs from TEST_CODE
if (!normalizeRoomCode(OTHER_CODE).ok) throw new Error("OTHER_CODE is not a valid room code");
const otherKey = await deriveRoomKey(OTHER_CODE);
if (otherKey.badge === ROOM_BADGE || otherKey.roomId === ROOM_ID) throw new Error("fixture room codes collide");
const VALID_TEXT = "Valid frame from the other phone.";
const ECHO_ID = 7777; // pinned outgoing msgId; the fixture carries a room-valid frame with this msgId ("own frame echoed back")
const ECHO_TEXT = "Own frame echoed";
// Wrong-room timeline (audio seconds; a frame decodes ~0.6 s after its audio ends and the receipt for the valid
// frame mutes the mic for ~1.25 s): wrong 2.6 (decodes 4.4, banner shows) -> valid 5.99 (decodes 7.8, clears) ->
// wrong 9.38 (decodes 11.2, 3.4 s after the clear, inside the 8 s window) -> own-echo 12.77 (decodes 14.6) ->
// wrong 16.56 (audio ends 17.75, decodes 18.4, 10.6 s after the clear). Initial 2.6 s and tail 3 s: the first
// outgoing send (1.2 s on air from the moment the chat opens) and the receipt stay clear of the fixture frames.
async function buildWrongRoomFixture() {
  const valid = await encodeMessage(roomKey.key, { msgId: 5001, type: TYPE.TEXT, payload: utf8.encode(VALID_TEXT), name: PEER });
  const wrong = await encodeMessage(otherKey.key, { msgId: 5002, type: TYPE.TEXT, payload: utf8.encode("Wrong room frame"), name: "WRONG-9" });
  const echo = await encodeMessage(roomKey.key, { msgId: ECHO_ID, type: TYPE.TEXT, payload: utf8.encode(ECHO_TEXT), name: "PHANTOM-9" });
  if (valid.chunks.length !== 1 || wrong.chunks.length !== 1 || echo.chunks.length !== 1) throw new Error("wrong-room fixture expects single-chunk frames");
  const samples = concatSamples([sil(2.6), wrong.chunks[0].tx.samples, sil(2.2), valid.chunks[0].tx.samples, sil(2.2), wrong.chunks[0].tx.samples, sil(2.2), echo.chunks[0].tx.samples, sil(2.6), wrong.chunks[0].tx.samples, sil(3)]);
  return { samples, seconds: samples.length / RATE };
}
const wrongFixture = await buildWrongRoomFixture();
const wrongWavPath = path.join(OUT, "wrongroom-mic.wav");
writeWav16(wrongWavPath, wrongFixture.samples);
const silentWavPath = path.join(OUT, "silent-mic.wav");
writeWav16(silentWavPath, sil(0.5));
const extraWavs = [wrongWavPath, silentWavPath];
const WRONG_URL = "tests/e2e/out/wrongroom-mic.wav";
const SILENT_URL = "tests/e2e/out/silent-mic.wav";
const sections = {}; // name -> seconds, filled by the high-risk sections at the end
console.log(`extra fixtures: wrong-room wav ${wrongFixture.seconds.toFixed(1)} s, silent wav 0.5 s`);

const browser = await chromium.launch({
  headless: true,
  args: ["--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const context = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true,
  permissions: ["clipboard-read", "clipboard-write"],
});
const page = await context.newPage();
// Replace the microphone with a looping stream of our encoded fixture, delivered through the same
// getUserMedia -> MediaStreamSource -> AudioWorklet path a real microphone takes. Count getUserMedia calls.
const wavUrl = new URL("tests/e2e/out/fake-mic.wav", BASE).href;
await page.addInitScript(micInit, { wavUrl, rate: RATE, loop: true, forceId: 0, blockFirst: false });
const consoleErrors = [];
page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
page.on("pageerror", (err) => consoleErrors.push("pageerror: " + err.message));

const $text = (sel) => page.textContent(sel);
const waitLive = (text) => page.waitForFunction((t) => document.getElementById("live").textContent === t, text, { timeout: 3000 });
const waitToast = (text) => page.waitForFunction((t) => {
  const el = document.getElementById("toast");
  return el.classList.contains("is-on") && el.textContent === t;
}, text, { timeout: 4000 });

await page.goto(BASE, { waitUntil: "load" });
await page.waitForTimeout(300);

// ---------- gate: default Create tab at 375×667 ----------
await page.setViewportSize({ width: 375, height: 667 });
await page.waitForTimeout(150);
check("gate is visible at load", await page.isVisible("#gate"));
check("chat is hidden at load", !(await page.isVisible("#chat")));
check("title carries the brand", /Humgram/.test(await page.title()), await page.title());
const gate = await page.evaluate(() => {
  const gateEl = document.getElementById("gate");
  const code = document.getElementById("create-code").textContent;
  return {
    createSelected: document.getElementById("gate-tab-create").getAttribute("aria-selected"),
    joinSelected: document.getElementById("gate-tab-join").getAttribute("aria-selected"),
    createTabIndex: document.getElementById("gate-tab-create").tabIndex,
    joinTabIndex: document.getElementById("gate-tab-join").tabIndex,
    createHidden: document.getElementById("gate-panel-create").hidden,
    joinHidden: document.getElementById("gate-panel-join").hidden,
    tablistLabel: document.getElementById("gate-tabs").getAttribute("aria-label"),
    code,
    words: code.split(" ").length,
    allWords: code.split(" ").every((w) => /^[a-z]+$/.test(w)),
    codeSelect: getComputedStyle(document.getElementById("create-code")).userSelect,
    copyVisible: !!document.getElementById("copy-code").offsetParent,
    copyText: document.getElementById("copy-code").textContent,
    shareHidden: document.getElementById("share-code").hidden,
    shareSupported: typeof navigator.share === "function",
    name: document.getElementById("gate-name").value,
    namePlaceholder: document.getElementById("gate-name").placeholder,
    nameMaxlength: document.getElementById("gate-name").hasAttribute("maxlength"),
    detailsOpen: document.querySelector("details.how").open,
    howSummary: document.querySelector("details.how summary").textContent,
    hasPassphrase: !!document.getElementById("gate-passphrase"),
    hasCallSign: !!document.getElementById("gate-call-sign"),
    eyebrows: document.querySelectorAll(".eyebrow").length,
    fits: gateEl.scrollHeight <= gateEl.clientHeight + 1,
    scrollH: gateEl.scrollHeight, clientH: gateEl.clientHeight,
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    ribbon: getComputedStyle(gateEl, "::before").content !== "none" && getComputedStyle(gateEl, "::before").width === "172px" && getComputedStyle(gateEl, "::after").maskImage !== "none" || getComputedStyle(gateEl, "::after").webkitMaskImage !== "none",
    noRing: !/box-shadow.*0px 0px 0px 108px/.test(getComputedStyle(gateEl, "::before").boxShadow),
  };
});
const firstCode = gate.code;
const codeWordsOk = gate.words === 6 && gate.allWords && new Set(firstCode.split(" ")).size >= 1 && firstCode.split(" ").every((w) => WORDLIST.includes(w));
check("gate opens on Create with a 6-word room code", gate.createSelected === "true" && gate.joinSelected === "false" && gate.createTabIndex === 0 && gate.joinTabIndex === -1 && !gate.createHidden && gate.joinHidden && gate.tablistLabel === "Room" && codeWordsOk, firstCode);
check("Create tab fits 375×667 unscrolled, no sideways scroll", gate.fits && gate.overflowX <= 0, `${gate.scrollH}/${gate.clientH}, overflow ${gate.overflowX}`);
check("Create shows monospace selectable code with Copy; Share hidden when unsupported", gate.copyVisible && gate.copyText === "Copy" && gate.codeSelect === "all" && (gate.shareSupported || gate.shareHidden), JSON.stringify({ select: gate.codeSelect, shareHidden: gate.shareHidden, shareSupported: gate.shareSupported }));
check("no passphrase, call sign, eyebrow or visible steps on the gate", !gate.hasPassphrase && !gate.hasCallSign && gate.eyebrows === 0 && gate.namePlaceholder === "Guest" && !gate.nameMaxlength, JSON.stringify({ hasPassphrase: gate.hasPassphrase, eyebrows: gate.eyebrows }));
check("How it works is collapsed", gate.detailsOpen === false && gate.howSummary === "How it works", gate.howSummary);
check("gate corner ribbon replaces the sonar rings", gate.ribbon && gate.noRing, JSON.stringify({ ribbon: gate.ribbon, noRing: gate.noRing }));
await page.screenshot({ path: path.join(OUT, "01-gate-create-375.png") });

// Copy -> "Copied" 2 s + live region + clipboard
await page.click("#copy-code");
await waitLive("Room code copied.");
const copiedAt = Date.now();
const copied = await page.evaluate(async () => ({ label: document.getElementById("copy-code").textContent, clip: await navigator.clipboard.readText() }));
check("Copy puts the code on the clipboard, shows 'Copied' and announces it", copied.label === "Copied" && copied.clip === firstCode, JSON.stringify(copied));
await page.waitForFunction(() => document.getElementById("copy-code").textContent === "Copy", null, { timeout: 4000 });
const copyResetMs = Date.now() - copiedAt;
const copyResetLabel = await page.textContent("#copy-code");
check("Copy label returns to Copy after about 2 s", copyResetLabel === "Copy" && copyResetMs >= 1800 && copyResetMs <= 3600, `label "${copyResetLabel}" after ${copyResetMs} ms`);

// ---------- tabs: keyboard, values kept, errors cleared ----------
await page.focus("#gate-tab-create");
await page.keyboard.press("ArrowRight");
const tabRight = await page.evaluate(() => ({
  active: document.activeElement.id,
  joinSelected: document.getElementById("gate-tab-join").getAttribute("aria-selected"),
  joinTab: document.getElementById("gate-tab-join").tabIndex,
  createTab: document.getElementById("gate-tab-create").tabIndex,
  joinHidden: document.getElementById("gate-panel-join").hidden,
  createHidden: document.getElementById("gate-panel-create").hidden,
}));
check("ArrowRight selects Join, shows its panel and moves focus", tabRight.active === "gate-tab-join" && tabRight.joinSelected === "true" && tabRight.joinTab === 0 && tabRight.createTab === -1 && !tabRight.joinHidden && tabRight.createHidden, JSON.stringify(tabRight));
await page.keyboard.press("Home");
check("Home selects Create", (await page.getAttribute("#gate-tab-create", "aria-selected")) === "true" && (await page.evaluate(() => document.activeElement.id)) === "gate-tab-create");
await page.keyboard.press("End");
check("End selects Join", (await page.getAttribute("#gate-tab-join", "aria-selected")) === "true");
await page.keyboard.press("ArrowLeft");
check("ArrowLeft wraps back to Create", (await page.getAttribute("#gate-tab-create", "aria-selected")) === "true");
await page.waitForTimeout(100);
await page.screenshot({ path: path.join(OUT, "01b-gate-join-375.png") });

// ---------- name validation: too long blocks the microphone ----------
await page.click("#gate-tab-create");
await page.fill("#gate-name", "abcdefghijklmnopqrstuvwxy"); // 25 UTF-8 bytes
await page.click("#create-go");
await page.waitForSelector("#gate-name-error:not([hidden])");
const nameErr = await page.evaluate(() => ({
  text: document.getElementById("gate-name-error").textContent,
  invalid: document.getElementById("gate-name").getAttribute("aria-invalid"),
  focus: document.activeElement.id,
  gum: window.__gumCalls,
}));
check("too-long name is refused under the field before the microphone", nameErr.text === NAME_TOO_LONG && nameErr.invalid === "true" && nameErr.focus === "gate-name" && nameErr.gum === 0, JSON.stringify(nameErr));
await page.fill("#gate-name", ME);
const nameFixed = await page.evaluate(() => ({
  hidden: document.getElementById("gate-name-error").hidden, text: document.getElementById("gate-name-error").textContent,
  invalid: document.getElementById("gate-name").hasAttribute("aria-invalid"), value: document.getElementById("gate-name").value,
}));
check("editing the name clears the field error", nameFixed.hidden && nameFixed.text === "" && !nameFixed.invalid && nameFixed.value === ME, JSON.stringify(nameFixed));

// ---------- Join validation ----------
await page.click("#gate-tab-join");
await page.fill("#join-code", "abandon ability");
await page.press("#join-code", "Enter");
await page.waitForSelector("#join-error:not([hidden])");
const joinErr = await page.evaluate(() => {
  const ta = document.getElementById("join-code");
  return { text: document.getElementById("join-error").textContent, invalid: ta.getAttribute("aria-invalid"), sel: ta.selectionStart, gum: window.__gumCalls };
});
check("Join with too few words shows 'Enter all 6 words.' with the caret at the end", joinErr.text === "Enter all 6 words." && joinErr.invalid === "true" && joinErr.sel === "abandon ability".length && joinErr.gum === 0, JSON.stringify(joinErr));
await page.fill("#join-code", "abandon ability able about above zoooo");
await page.press("#join-code", "Enter");
await page.waitForFunction(() => document.getElementById("join-error").textContent === "Word 6 isn't a room word.");
const joinErr2 = await page.evaluate(() => {
  const ta = document.getElementById("join-code");
  return { text: document.getElementById("join-error").textContent, selected: ta.value.slice(ta.selectionStart, ta.selectionEnd), focus: document.activeElement.id, appearance: getComputedStyle(ta).fontFamily.includes("mono") || getComputedStyle(ta).fontFamily.includes("Mono") };
});
check("unknown word names its 1-based position and selects the bad word", joinErr2.text === "Word 6 isn't a room word." && joinErr2.selected === "zoooo" && joinErr2.focus === "join-code", JSON.stringify(joinErr2));
await page.fill("#join-code", "abandon ability able");
const joinFixed = await page.evaluate(() => ({
  hidden: document.getElementById("join-error").hidden, text: document.getElementById("join-error").textContent,
  invalid: document.getElementById("join-code").hasAttribute("aria-invalid"), value: document.getElementById("join-code").value,
}));
check("editing the code clears the Join error", joinFixed.hidden && joinFixed.text === "" && !joinFixed.invalid && joinFixed.value === "abandon ability able", JSON.stringify(joinFixed));

// switching tabs keeps values and clears errors
await page.fill("#join-code", "abandon ability");
await page.press("#join-code", "Enter");
await page.waitForSelector("#join-error:not([hidden])");
await page.screenshot({ path: path.join(OUT, "01c-gate-join-error-375.png") });
await page.click("#gate-tab-create");
const switched = await page.evaluate(() => ({ errHidden: document.getElementById("join-error").hidden, invalid: document.getElementById("join-code").hasAttribute("aria-invalid") }));
await page.click("#gate-tab-join");
const keptValue = await page.inputValue("#join-code");
check("switching tabs clears errors and keeps the typed value", switched.errHidden && !switched.invalid && keptValue === "abandon ability", JSON.stringify({ switched, keptValue }));

// ---------- join TEST_CODE (caps + dashes tolerated), Enter submits ----------
await page.evaluate(() => {
  window.__busyLog = [];
  const go = document.getElementById("join-go");
  new MutationObserver(() => {
    if (go.getAttribute("aria-busy") === "true" && window.__busyLog.at(-1)?.busy !== true) {
      window.__busyLog.push({
        busy: true,
        label: document.getElementById("join-go-label").textContent,
        spinner: !document.getElementById("join-go-spinner").hidden,
        nameDisabled: document.getElementById("gate-name").disabled,
        tabsDisabled: document.getElementById("gate-tab-create").disabled && document.getElementById("gate-tab-join").disabled,
        otherCtasDisabled: document.getElementById("create-go").disabled,
        focus: document.activeElement.id,
      });
    }
  }).observe(document.getElementById("gate"), { subtree: true, attributes: true, childList: true, characterData: true });
});
await page.fill("#join-code", "Abandon-ABILITY able, about_above absent");
await page.press("#join-code", "Enter");
await page.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
await page.waitForTimeout(200);
const busyLog = await page.evaluate(() => window.__busyLog);
check("while joining, the CTA shows 'Joining…' + spinner with aria-busy, the other controls are disabled and focus sits on the CTA",
  busyLog.length === 1 && busyLog[0].label === "Joining…" && busyLog[0].spinner && busyLog[0].nameDisabled && busyLog[0].tabsDisabled && busyLog[0].otherCtasDisabled && busyLog[0].focus === "join-go",
  JSON.stringify(busyLog));
const afterJoin = await page.evaluate(() => ({
  gum: window.__gumCalls,
  focus: document.activeElement.id,
  toastOn: document.getElementById("toast").classList.contains("is-on"),
  toastInTopbar: document.getElementById("toast").parentElement === document.getElementById("topbar"),
  badge: document.getElementById("room-badge-text").textContent,
  badgeTitle: document.getElementById("room-badge").getAttribute("title"),
  badgeText: document.getElementById("room-badge").textContent,
  presence: document.getElementById("presence").textContent,
  presenceLive: document.getElementById("presence").getAttribute("aria-live"),
  air: document.getElementById("air-label").textContent,
  tier: document.getElementById("tier-name").textContent + " " + document.getElementById("tier-rate").textContent,
  bars: document.getElementById("tier-bars").dataset.tier,
  joinValue: document.getElementById("join-code").value,
  createCode: document.getElementById("create-code").textContent,
  oldChips: [!!document.getElementById("me-chip"), !!document.getElementById("cipher-chip"), !!document.getElementById("status-text"), !!document.getElementById("status-dot")],
  bannerHidden: document.getElementById("room-banner").hidden,
  emptyVisible: !document.getElementById("empty").hidden,
  storedName: localStorage.getItem("humgram.v2.name"),
  sessionLen: sessionStorage.length,
  hash: location.hash,
}));
check("chat opens after joining and the Join code is dropped from the field", afterJoin.joinValue === "" && afterJoin.createCode === "" && afterJoin.hash === "", JSON.stringify({ joinValue: afterJoin.joinValue, createCode: afterJoin.createCode }));
check("getUserMedia was called once, on submit", afterJoin.gum === 1, String(afterJoin.gum));
check("success focuses the chat title (tabindex -1)", afterJoin.focus === "chat-title" && (await page.getAttribute("#chat-title", "tabindex")) === "-1", afterJoin.focus);
check("no on-air toast on entering the room (toast sits in the topbar, .is-on only when shown)", afterJoin.toastOn === false && afterJoin.toastInTopbar === true);
check("header badge is the derived 4-hex room badge with tooltip and sr text", /^[0-9a-f]{4}$/.test(ROOM_BADGE) && afterJoin.badge === `Room ${ROOM_BADGE.toUpperCase()}` && afterJoin.badgeTitle === "Both phones must show the same room badge" && afterJoin.badgeText.includes("Both phones must show the same room badge"), JSON.stringify({ badge: afterJoin.badge, expected: ROOM_BADGE }));
check("presence starts quiet with aria-live off; banner hidden; empty state shown; old chips gone",
  afterJoin.presence === "Waiting to hear the other phone." && afterJoin.presenceLive === "off" && afterJoin.bannerHidden && afterJoin.emptyVisible && afterJoin.oldChips.every((x) => !x),
  JSON.stringify({ presence: afterJoin.presence, oldChips: afterJoin.oldChips }));
check("default link tier is Fast and the air strip is listening", afterJoin.tier.startsWith("Fast") && afterJoin.bars === "2" && afterJoin.air === "LISTENING", JSON.stringify({ tier: afterJoin.tier, air: afterJoin.air }));
check("name is stored on gate submit, nothing in sessionStorage", afterJoin.storedName === ME && afterJoin.sessionLen === 0, JSON.stringify({ storedName: afterJoin.storedName, sessionLen: afterJoin.sessionLen }));

const emptyState = await page.evaluate(() => ({
  art: !!document.querySelector(".empty__art"),
  ribbon: !!document.querySelector(".empty__ribbon"),
  title: document.querySelector(".empty__title").textContent,
  text: document.querySelector(".empty__text").textContent,
  align: getComputedStyle(document.getElementById("empty")).textAlign,
}));
check("empty state shows the static ribbon + hint instead of the sonar art", emptyState.ribbon && !emptyState.art && emptyState.title === "It's quiet on the air." && emptyState.align === "left", JSON.stringify(emptyState));

// ---------- incoming: encrypted text, photo, voice from the fake microphone ----------
const t0 = Date.now();
await page.waitForSelector(".bubble--in .bubble__text", { timeout: 45000 });
const gotText = await $text(".bubble--in .bubble__text");
const sender = await $text(".bubble--in .bubble__sender");
check("encrypted text decoded from fake microphone", gotText === TEXT, `after ${((Date.now() - t0) / 1000).toFixed(1)} s: "${gotText}"`);
check("sender name decoded from inside the ciphertext", sender === PEER, sender);
const presenceHeard = await page.evaluate(() => ({ text: document.getElementById("presence").textContent, bannerHidden: document.getElementById("room-banner").hidden }));
check("presence shows last heard from the sender with 24h HH:MM", /^Last heard from WREN-27 · ([01]\d|2[0-3]):[0-5]\d$/.test(presenceHeard.text) && presenceHeard.bannerHidden, presenceHeard.text);
await page.screenshot({ path: path.join(OUT, "02-chat-text-mobile.png") });

await page.waitForSelector(".msg--in .bubble__img", { timeout: 60000 });
const imgInfo = await page.evaluate(() => {
  const img = document.querySelector(".msg--in .bubble__img");
  return { complete: img.complete, w: img.naturalWidth, h: img.naturalHeight, prefix: img.src.slice(0, 23), alt: img.alt };
});
check("encrypted photo decoded from fake microphone", imgInfo.complete && imgInfo.w > 0 && imgInfo.prefix === "data:image/jpeg;base64,", JSON.stringify(imgInfo));
check("photo has alt text", /Photo from WREN-27/.test(imgInfo.alt), imgInfo.alt);

// the 2-chunk voice note shows a muted receiving placeholder at the log end until its last chunk arrives
await page.waitForSelector(".msg--receiving", { timeout: 60000 });
const receiving = await page.evaluate(() => {
  const li = document.querySelector(".msg--receiving");
  const count = li.querySelector(".rx-count");
  return {
    text: li.textContent.replace(/\s+/g, " ").trim(),
    ariaLabel: li.getAttribute("aria-label"),
    role: li.getAttribute("role"),
    countHidden: count.getAttribute("aria-hidden"),
    last: li === document.getElementById("message-list").lastElementChild,
    bubbleHidden: li.querySelector(".bubble").getAttribute("aria-hidden"),
  };
});
check("incoming multi-chunk message shows a receiving placeholder at the log end",
  /^WREN-27 ?Receiving… \d+ of \d+$/.test(receiving.text) && /^Receiving… \d+ of \d+$/.test(receiving.text.replace(/^WREN-27\s*/, "")) && receiving.ariaLabel === "Receiving a message from WREN-27" && receiving.role === "status" && receiving.countHidden === "true" && receiving.last && receiving.bubbleHidden === "true",
  JSON.stringify(receiving));

await page.waitForSelector(".msg--in .player", { timeout: 60000 });
const voiceInfo = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--in .voice");
  const a = bubble.querySelector("audio.voice__audio");
  const player = bubble.querySelector(".player");
  const play = bubble.querySelector(".player__play");
  const seek = bubble.querySelector(".player__seek");
  const pr = play.getBoundingClientRect();
  return {
    src: a.src.slice(0, 22), controls: a.controls, hidden: a.hidden, a11yLabel: a.getAttribute("aria-label"),
    player: !!player, dir: player && player.dataset.dir,
    playLabel: play && play.getAttribute("aria-label"),
    playBox: Math.round(pr.width) + "x" + Math.round(pr.height),
    seekTag: seek && seek.tagName, seekType: seek && seek.type, seekLabel: seek && seek.getAttribute("aria-label"), seekStep: seek && seek.step,
    tag: bubble.querySelector(".voice__label").textContent,
    receiving: document.querySelectorAll(".msg--receiving").length,
    lastIsVoice: document.getElementById("message-list").lastElementChild.querySelector(".voice__audio") !== null,
    nativeControls: document.querySelectorAll("audio[controls]").length,
  };
});
check("encrypted voice note decoded with a custom player (no native audio controls)",
  voiceInfo.src.startsWith("data:audio/wav;base64,") && voiceInfo.controls === false && voiceInfo.hidden === true && voiceInfo.a11yLabel === null && voiceInfo.player && voiceInfo.dir === "in" && voiceInfo.playLabel === "Play voice note" && voiceInfo.playBox === "44x44" && voiceInfo.seekTag === "INPUT" && voiceInfo.seekType === "range" && voiceInfo.seekLabel === "Seek voice note" && voiceInfo.seekStep === "0.1" && voiceInfo.nativeControls === 0,
  JSON.stringify(voiceInfo));
check("receiving placeholder is swapped in place for the finished voice note", voiceInfo.receiving === 0 && voiceInfo.lastIsVoice, JSON.stringify({ receiving: voiceInfo.receiving, lastIsVoice: voiceInfo.lastIsVoice }));
check("incoming voice note has its label and a screen-reader name", /^Voice note( · \d+:\d\d)?$/.test(voiceInfo.tag) && voiceInfo.playLabel === "Play voice note", voiceInfo.tag);
await page.waitForFunction(() => {
  const t = document.querySelector(".msg--in .player__time");
  const s = document.querySelector(".msg--in .player__seek");
  return t && /\/\s*0:0[1-9]/.test(t.textContent) && s && /^0:00 of 0:0[1-9]$/.test(s.getAttribute("aria-valuetext") || "");
}, null, { timeout: 5000 });
const tc = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--in .voice");
  const seek = bubble.querySelector(".player__seek");
  return { time: bubble.querySelector(".player__time").textContent.replace(/\s+/g, " ").trim(), valueText: seek.getAttribute("aria-valuetext"), max: Number(seek.max) };
});
check("voice player timecode + aria-valuetext show the fixture WAV's duration (not –:––)",
  /^0:00 \/ 0:0[1-9]$/.test(tc.time) && /^0:00 of 0:0[1-9]$/.test(tc.valueText) && tc.max > 0.1 && tc.max < 2, JSON.stringify(tc));
await page.waitForTimeout(700);
await page.screenshot({ path: path.join(OUT, "03-chat-all-mobile.png") });

// custom transport: pause mid-play -> the disc goes back to Play; seek range moves currentTime + aria-valuetext
await page.click(".msg--in .player__play");
await page.waitForFunction(() => document.querySelector(".msg--in .player__play").getAttribute("aria-label") === "Pause voice note", null, { timeout: 2000 });
await page.click(".msg--in .player__play");
await page.waitForFunction(() => {
  const b = document.querySelector(".msg--in .player__play");
  const a = document.querySelector(".msg--in .voice__audio");
  return b.getAttribute("aria-label") === "Play voice note" && a.paused;
}, null, { timeout: 1500 });
const paused = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--in .voice");
  const a = bubble.querySelector("audio.voice__audio");
  return { label: bubble.querySelector(".player__play").getAttribute("aria-label"), paused: a.paused, ended: a.ended, currentTime: a.currentTime };
});
check("pausing the voice note mid-play returns the disc to 'Play voice note'",
  paused.label === "Play voice note" && paused.paused && !paused.ended && paused.currentTime > 0 && paused.currentTime < 0.3, JSON.stringify(paused));
const sought = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--in .voice");
  const seek = bubble.querySelector(".player__seek");
  const a = bubble.querySelector("audio.voice__audio");
  seek.value = "0.1";
  seek.dispatchEvent(new Event("input", { bubbles: true }));
  return {
    valueText: seek.getAttribute("aria-valuetext"), currentTime: a.currentTime, p: bubble.querySelector(".player").style.getPropertyValue("--p"),
    time: bubble.querySelector(".player__time").textContent.replace(/\s+/g, " ").trim(), label: bubble.querySelector(".player__play").getAttribute("aria-label"), paused: a.paused,
  };
});
check("moving the seek range sets currentTime and updates aria-valuetext and the bar",
  sought.paused && Math.abs(sought.currentTime - 0.1) < 0.02 && sought.valueText === "0:00 of 0:01" && parseFloat(sought.p) > 25 && parseFloat(sought.p) < 42 && sought.label === "Play voice note", JSON.stringify(sought));

// custom transport: play the incoming note, let it finish -> replay glyph + bar at 100 %
await page.click(".msg--in .player__play");
await page.waitForFunction(() => document.querySelector(".msg--in .player__play").getAttribute("aria-label") === "Replay voice note", null, { timeout: 6000 });
const played = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--in .voice");
  const player = bubble.querySelector(".player");
  const a = bubble.querySelector("audio.voice__audio");
  const seek = bubble.querySelector(".player__seek");
  return { paused: a.paused, ended: a.ended, p: player.style.getPropertyValue("--p"), time: bubble.querySelector(".player__time").textContent.replace(/\s+/g, " ").trim(), valueText: seek.getAttribute("aria-valuetext"), label: bubble.querySelector(".player__play").getAttribute("aria-label"), glyph: bubble.querySelector(".player__play").innerHTML.includes("<path") || bubble.querySelector(".player__play").innerHTML.includes("<rect") };
});
check("voice player plays from the 44px play disc and ends on Replay with the bar at 100 %",
  played.ended === true && parseFloat(played.p) >= 99.9 && /^0:0[01] \/ 0:0[1-9]$/.test(played.time) && /of 0:0[1-9]$/.test(played.valueText) && played.label === "Replay voice note" && played.glyph, JSON.stringify(played));

// repeated loops of the fake mic must not duplicate messages
await page.waitForTimeout(1200);
const counts = await page.evaluate(() => ({
  text: [...document.querySelectorAll(".bubble__text")].filter((e) => e.textContent.startsWith("Hello from the air")).length,
  images: document.querySelectorAll(".msg--in .bubble__img").length,
  voices: document.querySelectorAll(".msg--in .voice__audio").length,
  bubbles: document.querySelectorAll(".msg").length,
  emptyHidden: document.getElementById("empty").hidden,
  receiving: document.querySelectorAll(".msg--receiving").length,
}));
check("duplicate frames do not duplicate bubbles and the empty state hides", counts.text === 1 && counts.images === 1 && counts.voices === 1 && counts.bubbles === 3 && counts.emptyHidden && counts.receiving === 0, JSON.stringify(counts));

// ---------- outgoing text: Sending… Ns + Cancel -> cancelled + Retry ----------
const LONG_TEXT = "Outbound message for the room check. ".repeat(18).trim(); // ~740 bytes: one ~2.7 s frame at Fast
const findOut = `[...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent.startsWith("Outbound message"))`;
await page.fill("#msg-input", LONG_TEXT);
await page.press("#msg-input", "Enter");
await page.waitForSelector(".msg--out .bubble__text", { timeout: 3000 });
await page.waitForTimeout(260); // let the new bubble + pill settle before measuring
const sendState = await page.evaluate(({ findOut }) => {
  const li = eval(findOut);
  const btn = li.querySelector(".msg-action");
  return {
    id: li.dataset.id,
    time: li.querySelector("time").textContent,
    status: li.querySelector(".status").textContent,
    btn: btn && btn.textContent,
    aria: btn && btn.getAttribute("aria-label"),
    btnH: btn && Math.round(btn.getBoundingClientRect().height),
    metaLive: li.querySelector(".bubble__meta").getAttribute("aria-live"),
    air: document.getElementById("air-label").textContent,
  };
}, { findOut });
check("outgoing text shows 'Sending… Ns' with Cancel (aria-labelled, ≥28px, meta aria-live off)",
  /^Sending… [1-9]\d*s$/.test(sendState.status) && sendState.btn === "Cancel" && sendState.aria === "Cancel sending this message" && sendState.btnH >= 28 && sendState.metaLive === "off" && sendState.air === "TRANSMITTING",
  JSON.stringify(sendState));
await page.waitForTimeout(1100);
const tickState = await page.evaluate(({ findOut }) => eval(findOut).querySelector(".status").textContent, { findOut });
check("sending countdown drops at least once per second", tickState !== sendState.status, `${sendState.status} -> ${tickState}`);

await page.locator(".msg--out .msg-action").first().click();
await page.waitForFunction(({ findOut }) => /cancelled/.test(eval(findOut).querySelector(".status").textContent), { findOut });
await waitLive("Message cancelled. Not sent.");
const cancelled = await page.evaluate(({ findOut }) => {
  const li = eval(findOut);
  const btn = li.querySelector(".msg-action");
  return {
    status: li.querySelector(".status").textContent,
    btn: btn && btn.textContent,
    aria: btn && btn.getAttribute("aria-label"),
    btnH: btn && Math.round(btn.getBoundingClientRect().height),
    focusBubble: document.activeElement === li,
    failedRing: li.querySelector(".bubble").classList.contains("bubble--failed"),
    air: document.getElementById("air-label").textContent,
  };
}, { findOut });
check("Cancel turns the bubble into 'Not sent — cancelled' with Retry, no alarm ring, and keeps focus on the bubble",
  cancelled.status === "Not sent — cancelled" && cancelled.btn === "Retry" && cancelled.aria === "Retry sending this message" && cancelled.btnH >= 28 && cancelled.focusBubble && !cancelled.failedRing && cancelled.air === "LISTENING",
  JSON.stringify(cancelled));

// Retry -> becomes an active send again with the same id and time, then cancel once more to free the air
await page.evaluate(({ findOut }) => eval(findOut).querySelector(".msg-action").click(), { findOut });
const readOut = ({ findOut }) => {
  const li = eval(findOut);
  const st = li.querySelector(".status");
  const btn = li.querySelector(".msg-action");
  return {
    id: li.dataset.id, time: li.querySelector("time").textContent,
    status: li.querySelector(".status__text")?.textContent ?? st.textContent, state: st.dataset.state,
    btn: btn ? btn.textContent : null, aria: btn ? btn.getAttribute("aria-label") : null, act: btn ? btn.dataset.act : null,
    failedRing: li.querySelector(".bubble").classList.contains("bubble--failed"), focused: document.activeElement === li,
  };
};
await page.waitForFunction(({ findOut }) => {
  const li = eval(findOut);
  const btn = li.querySelector(".msg-action");
  return /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(li.querySelector(".status__text")?.textContent || "") && btn && btn.dataset.act === "cancel";
}, { findOut }, { timeout: 5000 });
const retried = await page.evaluate(readOut, { findOut });
check("Retry makes the same message an active send again (same id and time, Cancel shown)",
  retried.id === sendState.id && retried.time === sendState.time && /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(retried.status) && retried.btn === "Cancel" && retried.aria === "Cancel sending this message" && retried.act === "cancel",
  JSON.stringify(retried));
await page.evaluate(({ findOut }) => eval(findOut).querySelector(".msg-action").click(), { findOut });
await page.waitForFunction(({ findOut }) => eval(findOut).querySelector(".status__text")?.textContent === "Not sent — cancelled", { findOut }, { timeout: 5000 });
const recancelled = await page.evaluate(readOut, { findOut });
check("cancelling the retried send returns it to cancelled with Retry, no failed ring, focus on the bubble",
  recancelled.status === "Not sent — cancelled" && recancelled.btn === "Retry" && recancelled.aria === "Retry sending this message" && recancelled.act === "retry" && !recancelled.failedRing && recancelled.focused,
  JSON.stringify(recancelled));

// ---------- photo flow: pick a file, see confirmation, then cancel ----------
await page.setInputFiles("#photo-input", jpegPath);
await page.waitForSelector("#photo-dialog[open]", { timeout: 5000 });
const photoMeta = await page.textContent("#photo-meta");
check("photo preview shows size and airtime estimate", /KB/.test(photoMeta) && /about .* on /.test(photoMeta), photoMeta);
const previewOk = await page.evaluate(() => { const i = document.getElementById("photo-preview"); return i.complete && i.naturalWidth > 0; });
check("photo preview renders", previewOk);
await page.waitForTimeout(380); // dialog enter settles before the screenshot
await page.screenshot({ path: path.join(OUT, "06-photo-dialog.png") });
const beforeCancel = await page.locator(".msg").count();
await page.click("#photo-cancel");
await page.waitForFunction(() => !document.getElementById("photo-dialog").open);
check("cancelling the photo dialog leaves no message", (await page.locator(".msg").count()) === beforeCancel, `${beforeCancel} -> ${await page.locator(".msg").count()}`);

// ---------- voice note recording flow ----------
await page.waitForFunction(() => /listening/i.test(document.getElementById("air-label").textContent), null, { timeout: 8000 });
await page.click("#record-btn");
await page.waitForSelector("#recorder:not([hidden])", { timeout: 3000 });
check("record button switches the composer to a live recorder", await page.isVisible("#rec-stop"), "recorder visible");
await page.waitForTimeout(900);
await page.click("#rec-stop");
await page.waitForSelector("#audio-dialog[open]", { timeout: 5000 });
const audioMeta = await page.textContent("#audio-meta");
await page.waitForFunction(() => {
  const t = document.getElementById("audio-time");
  return t && /\/\s*0:\d\d/.test(t.textContent);
}, null, { timeout: 5000 });
const audioPreview = await page.evaluate(() => {
  const d = document.getElementById("audio-dialog");
  const a = document.getElementById("audio-preview");
  const player = d.querySelector(".player");
  const play = d.querySelector(".player__play");
  const seek = d.querySelector(".player__seek");
  const body = d.querySelector(".dialog__body");
  const bs = getComputedStyle(body);
  const innerW = body.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight);
  return {
    src: a.src.slice(0, 5), controls: a.controls, hidden: a.hidden, player: !!player, dir: player && player.dataset.dir,
    playLabel: play && play.getAttribute("aria-label"), seekLabel: seek && seek.getAttribute("aria-label"), seekType: seek && seek.type,
    nativeControls: d.querySelectorAll("audio[controls]").length,
    full: player ? Math.abs(player.offsetWidth - innerW) <= 2 : false,
    time: document.getElementById("audio-time").textContent.replace(/\s+/g, " ").trim(),
  };
});
check("stopping a recording opens the voice note preview with the custom player (no native audio chrome)",
  /Voice note · \d+:\d\d/.test(audioMeta) && /KB/.test(audioMeta) && /about .* on /.test(audioMeta) && audioPreview.src === "blob:" && audioPreview.controls === false && audioPreview.hidden && audioPreview.player && audioPreview.dir === "in" && audioPreview.playLabel === "Play voice note" && audioPreview.seekLabel === "Seek voice note" && audioPreview.seekType === "range" && audioPreview.nativeControls === 0 && audioPreview.full && /^0:00 \/ 0:\d\d$/.test(audioPreview.time),
  JSON.stringify({ ...audioPreview, meta: audioMeta.slice(0, 90) }));
await page.waitForTimeout(380); // dialog enter settles before the screenshot
await page.screenshot({ path: path.join(OUT, "07-voice-dialog.png") });
// cancel once, then record and send for real
await page.click("#audio-cancel");
await page.waitForFunction(() => !document.getElementById("audio-dialog").open);
check("cancelling the voice dialog leaves no message", (await page.locator(".msg").count()) === beforeCancel, String(await page.locator(".msg").count()));

await page.click("#record-btn");
await page.waitForSelector("#recorder:not([hidden])", { timeout: 3000 });
await page.waitForTimeout(700);
await page.click("#rec-stop");
await page.waitForSelector("#audio-dialog[open]", { timeout: 5000 });
await page.click("#audio-send");
await page.waitForSelector(".msg--out .voice__audio", { state: "attached", timeout: 3000 });
await page.waitForFunction(() => {
  const b = document.querySelector(".msg--out .voice__audio")?.closest(".bubble");
  return b && b.querySelector(".msg-action")?.dataset.act === "cancel";
}, null, { timeout: 8000 });
const voiceOut = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--out .voice__audio").closest(".bubble");
  const btn = bubble.querySelector(".msg-action");
  const player = bubble.querySelector(".player");
  const play = bubble.querySelector(".player__play");
  const a = bubble.querySelector(".voice__audio");
  return { src: a.src.slice(0, 22), controls: a.controls, label: bubble.querySelector(".voice__label").textContent, status: bubble.querySelector(".status").textContent, aria: btn && btn.getAttribute("aria-label"), act: btn && btn.dataset.act, playerDir: player && player.dataset.dir, playLabel: play && play.getAttribute("aria-label") };
});
check("recorded voice note is sent as an outgoing bubble (custom player, dir=out) with status + Cancel",
  /^data:audio\//.test(voiceOut.src) && voiceOut.controls === false && /Voice note · \d+:\d\d/.test(voiceOut.label) && /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(voiceOut.status) && voiceOut.aria === "Cancel sending this voice note" && voiceOut.act === "cancel" && voiceOut.playerDir === "out" && voiceOut.playLabel === "Play voice note",
  JSON.stringify(voiceOut));
await page.waitForTimeout(380); // exit animation settles + bubble springs in
await page.screenshot({ path: path.join(OUT, "08-chat-voice-out-mobile.png") });
// cancel the voice send so the air is free for the next checks
await page.locator(".msg--out", { has: page.locator(".voice__audio") }).locator(".msg-action").click();
await page.waitForFunction(() => /cancelled/.test(document.querySelector(".msg--out .voice__audio").closest(".bubble").querySelector(".status").textContent));
const voiceCancelled = await page.evaluate(() => {
  const bubble = document.querySelector(".msg--out .voice__audio").closest(".bubble");
  const btn = bubble.querySelector(".msg-action");
  return { status: bubble.querySelector(".status").textContent, aria: btn && btn.getAttribute("aria-label"), focus: document.activeElement === bubble.closest(".msg"), air: document.getElementById("air-label").textContent };
});
check("voice note send can be cancelled and retried (with its own aria label), air back to listening",
  voiceCancelled.status === "Not sent — cancelled" && voiceCancelled.aria === "Retry sending this voice note" && voiceCancelled.focus && voiceCancelled.air === "LISTENING",
  JSON.stringify(voiceCancelled));

// ---------- settings: new structure ----------
await page.click("#settings-btn");
await page.waitForSelector("#settings-dialog[open]");
await page.waitForTimeout(380); // let the dialog enter animation settle before measuring
const settings = await page.evaluate(() => {
  const d = document.getElementById("settings-dialog");
  const sections = [...d.querySelectorAll(".dialog__head, .field, details.disclosure, .settings-danger, .about-line, #settings-save")].map((e) => e.id || e.className);
  const save = document.getElementById("settings-save").getBoundingClientRect();
  const body = getComputedStyle(d.querySelector(".dialog__body"));
  const innerW = d.querySelector(".dialog__body").clientWidth - parseFloat(body.paddingLeft) - parseFloat(body.paddingRight);
  return {
    focus: document.activeElement.id,
    name: document.getElementById("settings-name").value,
    placeholder: document.getElementById("settings-name").placeholder,
    nameHint: document.getElementById("settings-name-hint").textContent,
    badge: document.getElementById("settings-badge-text").textContent,
    roomHint: document.getElementById("settings-room-hint").textContent,
    changeRoom: document.getElementById("settings-change-room").textContent,
    detailsOpen: d.querySelector("details.disclosure").open,
    detailsSummary: d.querySelector("details.disclosure summary").textContent,
    linkFacts: document.getElementById("link-facts-text").textContent,
    about: d.querySelector(".about-line").textContent,
    dangerHint: d.querySelector(".settings-danger .hint").textContent,
    clearText: document.getElementById("clear-history").textContent,
    saveText: document.getElementById("settings-save").textContent,
    saveFull: Math.abs(save.width - innerW) <= 2,
    primaries: [...d.querySelectorAll(".btn--primary")].length,
    old: [!!document.getElementById("settings-passphrase"), !!document.getElementById("passphrase-apply"), /Sound link|Call sign|Modem:/.test(d.textContent)],
    sections,
    scrollable: d.scrollHeight > d.clientHeight,
  };
});
check("Settings opens focused on Your name with the saved name", settings.focus === "settings-name" && settings.name === ME && settings.placeholder === "Guest" && settings.nameHint === "Shown on your messages. Leave blank to appear as Guest.", JSON.stringify({ focus: settings.focus, name: settings.name }));
check("Settings Room row shows the badge, helper and Change room", settings.badge === `Room ${ROOM_BADGE.toUpperCase()}` && settings.roomHint === "Both phones must show the same room badge" && settings.changeRoom === "Change room", JSON.stringify({ badge: settings.badge, roomHint: settings.roomHint }));
check("Link speed disclosure is closed ('Fast — 4.4 kbps')", settings.detailsOpen === false && /Link speed/.test(settings.detailsSummary) && /Fast — 4\.4 kbps/.test(settings.detailsSummary), settings.detailsSummary);
check("Settings has one full-width primary Save, quiet Clear history with hint, and the About line",
  settings.saveText === "Save" && settings.saveFull && settings.primaries === 1 && settings.clearText === "Clear history" && settings.dangerHint === "Removes all messages and media on this phone." && settings.about === "ROBUSTO 0BSD · AES-256-GCM",
  JSON.stringify({ saveFull: settings.saveFull, primaries: settings.primaries, about: settings.about }));
check("Settings order: head → Your name → Room → Link speed → Clear history → About → Save",
  JSON.stringify(settings.sections) === JSON.stringify(["dialog__head", "field", "field", "disclosure", "settings-danger", "about-line", "settings-save"]), JSON.stringify(settings.sections));
check("old passphrase / Apply / Sound link / modem paragraph are gone", settings.old.every((x) => !x), JSON.stringify(settings.old));
await page.click("details.disclosure summary");
await page.waitForTimeout(100);
const facts = await page.textContent("#link-facts-text");
check("Link facts text says room code (no passphrase)", /room code/.test(facts) && !/passphrase/i.test(facts) && /kbps/.test(facts), facts.slice(-70));
await page.screenshot({ path: path.join(OUT, "05-settings-dialog.png") });

// Esc discards edits
await page.fill("#settings-name", "TEMP NAME");
await page.keyboard.press("Escape");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open);
await page.click("#settings-btn");
await page.waitForSelector("#settings-dialog[open]");
const reopened = await page.evaluate(() => ({ name: document.getElementById("settings-name").value, focus: document.activeElement.id }));
check("Esc closes Settings and discards edits", reopened.name === ME && reopened.focus === "settings-name", JSON.stringify(reopened));

// invalid Save stays open, shows error, focuses input
await page.fill("#settings-name", "é".repeat(13)); // 26 UTF-8 bytes, only 13 chars
await page.press("#settings-name", "Enter");
const invalid = await page.evaluate(() => ({
  open: document.getElementById("settings-dialog").open,
  err: document.getElementById("settings-name-error").textContent,
  hidden: document.getElementById("settings-name-error").hidden,
  invalid: document.getElementById("settings-name").getAttribute("aria-invalid"),
  focus: document.activeElement.id,
}));
check("invalid Save shows the inline name error, stays open and focuses the field", invalid.open && !invalid.hidden && invalid.err === NAME_TOO_LONG && invalid.invalid === "true" && invalid.focus === "settings-name", JSON.stringify(invalid));

// blank name saves as Guest
await page.fill("#settings-name", "");
await page.press("#settings-name", "Enter");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open);
await waitToast("Saved — you'll appear as Guest.");
const guestSave = await page.evaluate(() => {
  const t = document.getElementById("toast");
  return { stored: localStorage.getItem("humgram.v2.name"), focus: document.activeElement.id, toastParent: t.parentElement.id, toastOn: t.classList.contains("is-on"), toastVis: getComputedStyle(t).visibility, toastPos: getComputedStyle(t).position, toastAlign: getComputedStyle(t).textAlign };
});
check("saving a blank name stores Guest, toasts (in the topbar, .is-on, visible) and returns focus to the opener", guestSave.stored === "" && guestSave.focus === "settings-btn" && guestSave.toastParent === "topbar" && guestSave.toastOn && guestSave.toastVis === "visible" && guestSave.toastPos === "absolute" && guestSave.toastAlign === "left", JSON.stringify(guestSave));

// real name again (from the tier chip, which also opens Settings)
await page.click("#tier-chip");
await page.waitForSelector("#settings-dialog[open]");
await page.fill("#settings-name", ME);
await page.press("#settings-name", "Enter");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open);
await waitToast("Name saved.");
const nameSave = await page.evaluate(() => ({ stored: localStorage.getItem("humgram.v2.name"), focus: document.activeElement.id }));
check("saving a name stores it, toasts 'Name saved.' and returns focus to the tier chip", nameSave.stored === ME && nameSave.focus === "tier-chip", JSON.stringify(nameSave));

// ---------- storage shape + Change room (Settings) ----------
const storedShape = await page.evaluate(() => {
  const raw = localStorage.getItem("humgram.v2.rooms") || "";
  const data = JSON.parse(raw);
  const keys = Object.keys(data.rooms);
  return {
    v: data.v, keys, count: data.rooms[keys[0]].messages.length,
    statuses: data.rooms[keys[0]].messages.filter((m) => m.dir === "out").map((m) => m.status),
    hasEarlier: "earlier" in data, rawHasCode: raw.includes("abandon"),
  };
});
check("history is stored per room under the 16-hex room id (never the code)",
  storedShape.v === 1 && storedShape.keys.length === 1 && storedShape.keys[0] === ROOM_ID && storedShape.count === 5 && !storedShape.hasEarlier && !storedShape.rawHasCode,
  JSON.stringify({ keys: storedShape.keys, count: storedShape.count, statuses: storedShape.statuses }));

await page.click("#settings-btn");
await page.waitForSelector("#settings-dialog[open]");
await page.click("#settings-change-room");
await page.waitForSelector("#gate:not([hidden])");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open, null, { timeout: 2000 });
await page.waitForTimeout(60);
const changeS = await page.evaluate(() => ({
  chatHidden: document.getElementById("chat").hidden,
  createSelected: document.getElementById("gate-tab-create").getAttribute("aria-selected"),
  joinHidden: document.getElementById("gate-panel-join").hidden,
  code: document.getElementById("create-code").textContent,
  focus: document.activeElement.id,
  settingsOpen: document.getElementById("settings-dialog").open,
  storedName: localStorage.getItem("humgram.v2.name"),
  roomKeys: Object.keys(JSON.parse(localStorage.getItem("humgram.v2.rooms")).rooms),
  badgeDefault: document.getElementById("room-badge-text").textContent,
}));
check("Change room (Settings) lands on Create with a fresh code and focuses the active tab",
  changeS.chatHidden && changeS.createSelected === "true" && changeS.joinHidden && changeS.code !== firstCode && /^([a-z]+ ){5}[a-z]+$/.test(changeS.code) && changeS.focus === "gate-tab-create" && !changeS.settingsOpen,
  JSON.stringify(changeS));
check("Change room deletes nothing from storage", changeS.storedName === ME && changeS.roomKeys.length === 1 && changeS.roomKeys[0] === ROOM_ID, JSON.stringify({ roomKeys: changeS.roomKeys }));

// ---------- reload: gate returns (no sessionStorage), re-join restores history, pending -> failed ----------
// Re-join first and send one short message that is still pending when the page reloads.
await page.click("#gate-tab-join");
await page.fill("#join-code", TEST_CODE);
await page.press("#join-code", "Enter");
await page.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
await page.fill("#msg-input", "Unfinished on reload");
await page.press("#msg-input", "Enter");
await page.waitForFunction(() => {
  const li = [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === "Unfinished on reload");
  return li && /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(li.querySelector(".status__text")?.textContent || "") && li.querySelector(".msg-action")?.dataset.act === "cancel";
}, null, { timeout: 5000 });
const pending = await page.evaluate(() => {
  const li = [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === "Unfinished on reload");
  const btn = li.querySelector(".msg-action");
  return { status: li.querySelector(".status__text").textContent, act: btn?.dataset.act, aria: btn?.getAttribute("aria-label") };
});
check("a new outgoing message becomes an active send (Cancel shown) before reload",
  /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(pending.status) && pending.act === "cancel" && pending.aria === "Cancel sending this message", JSON.stringify(pending));
await page.reload({ waitUntil: "load" });
await page.waitForTimeout(300);
const afterReload = await page.evaluate(() => ({
  gateVisible: !document.getElementById("gate").hidden,
  chatHidden: document.getElementById("chat").hidden,
  sessionLen: sessionStorage.length,
  passphrase: sessionStorage.getItem("humgram.v2.passphrase"),
  name: document.getElementById("gate-name").value,
  joinVisible: !document.getElementById("gate-panel-join").hidden,
  createVisible: !document.getElementById("gate-panel-create").hidden,
  code: document.getElementById("create-code").textContent,
  stored: (() => { const d = JSON.parse(localStorage.getItem("humgram.v2.rooms")); const k = Object.keys(d.rooms)[0]; return { keys: Object.keys(d.rooms), status: d.rooms[k].messages.find((m) => m.text === "Unfinished on reload").status }; })(),
  storedName: localStorage.getItem("humgram.v2.name"),
  hash: location.hash,
}));
check("reload returns to the gate, nothing in sessionStorage, name prefilled", afterReload.gateVisible && afterReload.chatHidden && afterReload.sessionLen === 0 && afterReload.passphrase === null && afterReload.name === ME && afterReload.hash === "" && afterReload.code !== changeS.code, JSON.stringify({ sessionLen: afterReload.sessionLen, name: afterReload.name }));
check("pending message is still pending in storage until the room is loaded again", afterReload.stored.keys[0] === ROOM_ID && ["queued", "sending", "waiting"].includes(afterReload.stored.status), afterReload.stored.status);
await page.click("#gate-tab-join");
await page.fill("#join-code", TEST_CODE);
await page.press("#join-code", "Enter");
await page.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
await page.waitForTimeout(400);
const restored = await page.evaluate(() => {
  const out = [...document.querySelectorAll(".msg--out")];
  const failedEl = document.querySelector(".msg--out .bubble--failed");
  return {
    bubbles: document.querySelectorAll(".msg").length,
    incoming: document.querySelectorAll(".msg--in").length,
    failed: document.querySelectorAll(".bubble--failed").length,
    cancelled: document.querySelectorAll(".status--cancelled").length,
    actions: document.querySelectorAll(".msg-action").length,
    failedText: failedEl ? failedEl.querySelector(".status").textContent : "",
    failedAria: failedEl ? failedEl.querySelector(".msg-action").getAttribute("aria-label") : "",
    failedStatusClass: failedEl ? failedEl.querySelector(".status").classList.contains("status--failed") : false,
    emptyHidden: document.getElementById("empty").hidden,
    outStatuses: out.map((m) => m.querySelector(".status").textContent),
  };
});
check("re-joining restores the room history after reload", restored.bubbles === 6 && restored.incoming === 3 && restored.emptyHidden, JSON.stringify({ bubbles: restored.bubbles, incoming: restored.incoming }));
check("pending messages from the last session come back failed with the Retry copy",
  restored.failed === 1 && restored.cancelled === 2 && restored.actions === 3 && restored.failedText === "No reply. Is the other phone on this screen? Then Retry." && restored.failedAria === "Retry sending this message",
  JSON.stringify({ failed: restored.failed, cancelled: restored.cancelled, text: restored.failedText }));
check("failed bubble has the failed ring/status class", restored.failedStatusClass, JSON.stringify(restored.outStatuses));

// ---------- clear history ----------
let confirmMsg = "";
page.once("dialog", async (d) => { confirmMsg = d.message(); await d.accept(); });
await page.click("#settings-btn");
await page.waitForSelector("#settings-dialog[open]");
await page.click("#clear-history");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open, null, { timeout: 5000 });
await waitToast("History cleared.");
const cleared = await page.evaluate(() => ({
  bubbles: document.querySelectorAll(".msg").length,
  emptyVisible: !document.getElementById("empty").hidden,
  rooms: localStorage.getItem("humgram.v2.rooms"),
  name: localStorage.getItem("humgram.v2.name"),
  badge: document.getElementById("room-badge-text").textContent,
  chatHidden: document.getElementById("chat").hidden,
}));
check("Clear history confirms with the exact copy, wipes storage, closes and empties the thread",
  confirmMsg === "Erase all messages, photos and voice notes on this phone? This can't be undone." && cleared.bubbles === 0 && cleared.emptyVisible && cleared.rooms === null && cleared.name === ME && cleared.chatHidden === false && cleared.badge === `Room ${ROOM_BADGE.toUpperCase()}`,
  JSON.stringify({ confirmMsg, bubbles: cleared.bubbles, rooms: cleared.rooms }));

await page.click("#settings-btn");
await page.waitForSelector("#settings-dialog[open]");
await page.click("#clear-history");
await waitToast("Nothing to clear.");
const nothing = await page.evaluate(() => ({ open: document.getElementById("settings-dialog").open, text: document.getElementById("toast").textContent }));
check("Clear history with nothing stored toasts 'Nothing to clear.' and stays open", nothing.open && nothing.text === "Nothing to clear.", JSON.stringify(nothing));
await page.click("#settings-close");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open);

// ---------- layout checks ----------
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(200);
const overflow = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth - window.innerWidth, body: document.body.scrollWidth - window.innerWidth }));
check("no horizontal overflow at 390 px", overflow.doc <= 0 && overflow.body <= 0, JSON.stringify(overflow));
const tinyTargets = await page.evaluate(() => {
  const bad = [];
  for (const b of document.querySelectorAll("button")) {
    if (b.offsetParent === null) continue;
    const r = b.getBoundingClientRect();
    if (r.width < 24 || r.height < 24) bad.push(`${b.id || b.className}:${Math.round(r.width)}x${Math.round(r.height)}`);
  }
  return bad;
});
check("visible buttons are at least 24×24", tinyTargets.length === 0, tinyTargets.join(", "));
const unlabeled = await page.evaluate(() => [...document.querySelectorAll("button")].filter((b) => b.offsetParent !== null && !(b.textContent.trim() || b.getAttribute("aria-label"))).map((b) => b.id || b.className));
check("every visible button has a name", unlabeled.length === 0, unlabeled.join(", "));

// wide viewport
await page.setViewportSize({ width: 1280, height: 860 });
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(OUT, "09-chat-desktop.png") });
const wide = await page.evaluate(() => ({ w: Math.round(document.querySelector(".app").getBoundingClientRect().width), doc: document.documentElement.scrollWidth - window.innerWidth }));
check("desktop layout widens to a centred 980 px thread with no overflow", wide.w === 980 && wide.doc <= 0, JSON.stringify(wide));

const nativeAudio = await page.evaluate(() => ({ controls: document.querySelectorAll("audio[controls]").length, players: document.querySelectorAll(".player").length, audios: document.querySelectorAll("audio").length, allHidden: [...document.querySelectorAll("audio")].every((a) => a.hidden && a.controls === false) }));
check("no native audio controls anywhere; every voice note uses the custom hidden-audio .player", nativeAudio.controls === 0 && nativeAudio.audios === nativeAudio.players && nativeAudio.players > 0 && nativeAudio.allHidden, JSON.stringify(nativeAudio));

// the room code never lands in local/session storage
const codeLeak = await page.evaluate((code) => {
  const all = [];
  for (let i = 0; i < localStorage.length; i++) all.push(localStorage.getItem(localStorage.key(i)));
  for (let i = 0; i < sessionStorage.length; i++) all.push(sessionStorage.getItem(sessionStorage.key(i)));
  return all.some((v) => (v || "").includes(code)) || document.documentElement.outerHTML.includes(code);
}, TEST_CODE);
check("room code is nowhere in storage or the page source", codeLeak === false);

check("no console errors or exceptions", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));

// ======================= extra high-risk sections (fresh browser contexts) =======================
// Each section runs in its own context (clean storage) and records its own console errors.
async function section(name, fn) {
  const t = Date.now();
  try { await fn(); }
  catch (err) {
    check(`${name}: section ran to completion`, false, String((err && err.stack) || err).split("\n").slice(0, 3).join(" | ").slice(0, 400));
  }
  sections[name] = +((Date.now() - t) / 1000).toFixed(1);
  console.log(`-- section "${name}": ${sections[name]} s`);
}
async function openSession(wavFile, { loop = true, forceId = 0, blockFirst = false, init, initArg } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  const p = await ctx.newPage();
  const errors = [];
  p.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  p.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  if (init) await p.addInitScript(init, initArg);
  await p.addInitScript(micInit, { wavUrl: new URL(wavFile, BASE).href, rate: RATE, loop, forceId, blockFirst });
  await p.goto(BASE, { waitUntil: "load" });
  await p.waitForTimeout(300);
  return { ctx, p, errors };
}
async function joinRoom(p, code) {
  await p.click("#gate-tab-join");
  await p.fill("#join-code", code);
  await p.press("#join-code", "Enter");
  await p.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
}
async function sendText(p, text) {
  await p.fill("#msg-input", text);
  await p.press("#msg-input", "Enter");
}
// Measured state of one outgoing bubble (found by its exact text).
const outState = (p, text) => p.evaluate((t) => {
  const li = [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === t);
  if (!li) return null;
  const btn = li.querySelector(".msg-action");
  const st = li.querySelector(".status");
  return {
    id: li.dataset.id, status: li.querySelector(".status__text")?.textContent ?? st.textContent, state: st.dataset.state,
    btn: btn ? btn.textContent : null, aria: btn ? btn.getAttribute("aria-label") : null, act: btn ? btn.dataset.act : null,
    failedRing: li.querySelector(".bubble").classList.contains("bubble--failed"), focused: document.activeElement === li,
  };
}, text);
const ACTIVE_STATUS = /^(Sending… [1-9]\d*s|Waiting for receipt…)$/; // an in-flight send can only be Sending… Ns or Waiting for receipt…
const FAIL_COPY = "No reply. Is the other phone on this screen? Then Retry.";
const RELOAD_HINT = " Still no reply? Reload this page on both phones.";

// ---------- 1 + 5a/5b: wrong-room / unreadable state, banner, Change room (banner + Settings) ----------
await section("wrong-room state + Change room", async () => {
  const { ctx, p, errors } = await openSession(WRONG_URL, { loop: false, forceId: ECHO_ID });
  try {
    await p.evaluate(() => {
      window.__log = [];
      const snap = () => {
        const s = {
          t: performance.now(), presence: document.getElementById("presence").textContent, bannerHidden: document.getElementById("room-banner").hidden,
          incoming: document.querySelectorAll(".msg--in").length, receiving: document.querySelectorAll(".msg--receiving").length,
        };
        const last = window.__log.at(-1);
        if (last && last.presence === s.presence && last.bannerHidden === s.bannerHidden && last.incoming === s.incoming && last.receiving === s.receiving) return;
        window.__log.push(s);
      };
      snap();
      const mo = new MutationObserver(snap);
      mo.observe(document.getElementById("presence"), { childList: true, characterData: true, subtree: true });
      mo.observe(document.getElementById("room-banner"), { attributes: true, attributeFilter: ["hidden"] });
      mo.observe(document.getElementById("message-list"), { childList: true });
    });
    await joinRoom(p, TEST_CODE);
    // The outgoing id is pinned to ECHO_ID by the init script, matching the fixture's own-echo frame.
    await sendText(p, "Own echo message");
    await p.waitForSelector(".msg--out .msg-action[data-act='cancel']", { timeout: 3000 });
    const sentState = await outState(p, "Own echo message");
    // Cancel at once: frees the air before the first fixture frame and leaves nothing in flight, so the
    // banner Change room check below can assert storage is untouched.
    await p.click(".msg--out .msg-action");
    await p.waitForFunction(() => document.querySelector(".msg--out .status__text")?.textContent === "Not sent — cancelled", null, { timeout: 3000 });

    await p.waitForFunction(() => window.__decrypts.length >= 5, null, { timeout: 90000 });
    await p.waitForTimeout(350);
    const info = await p.evaluate(() => ({
      start: window.__fixtureStart, log: window.__log, dec: window.__decrypts,
      banner: {
        hidden: document.getElementById("room-banner").hidden, role: document.getElementById("room-banner").getAttribute("role"),
        live: document.getElementById("room-banner").getAttribute("aria-live"),
        title: document.querySelector("#room-banner .banner__title").textContent,
        thisRoom: document.getElementById("banner-this-room").textContent,
        otherRoom: document.getElementById("banner-other-room").textContent,
        otherAria: document.getElementById("banner-other-room").getAttribute("aria-label"),
        helper: document.querySelector("#room-banner .banner__helper").textContent,
        change: document.getElementById("banner-change-room").textContent,
      },
      bubbles: [...document.querySelectorAll(".msg")].map((m) => ({
        dir: m.classList.contains("msg--in") ? "in" : "out",
        text: m.querySelector(".bubble__text")?.textContent || "", sender: m.querySelector(".bubble__sender")?.textContent || "",
      })),
    }));
    const rel = (t) => +((t - info.start) / 1000).toFixed(2);
    const dec = info.dec;
    const states = info.log;
    const [, s1 = {}, s2 = {}, s3 = {}, s4 = {}] = states;
    const LAST_HEARD = /^Last heard from WREN-27 · ([01]\d|2[0-3]):[0-5]\d$/;
    const b = info.banner;
    check("wrong-room: unreadable frame shows the unreadable presence line + banner (this-phone badge, 'Room ····', Change room), no bubble",
      dec.length === 5 && dec[0].ok === false && s1.presence === UNREADABLE && s1.bannerHidden === false && s1.incoming === 0 && s1.receiving === 0 &&
      b.hidden === false && b.role === "status" && b.live === "polite" && b.title === UNREADABLE && b.thisRoom === `Room ${ROOM_BADGE.toUpperCase()}` &&
      b.otherRoom === "Room ····" && b.otherAria === "Other phone's room badge: not readable" && b.helper === "Both phones must show the same room badge" && b.change === "Change room",
      JSON.stringify({ decrypts: dec.length, firstAt: dec[0] && rel(dec[0].t), unreadableAt: s1.t && rel(s1.t), s1: { presence: s1.presence, bannerHidden: s1.bannerHidden, incoming: s1.incoming }, otherRoom: b.otherRoom, otherAria: b.otherAria }));
    const validBubble = info.bubbles.find((x) => x.dir === "in");
    check("valid TEST_CODE frame clears the banner, shows 'Last heard from WREN-27 · HH:MM' and delivers its bubble",
      dec[1].ok === true && LAST_HEARD.test(s2.presence || "") && s2.bannerHidden === true && s2.incoming === 1 && validBubble && validBubble.text === VALID_TEXT && validBubble.sender === PEER,
      JSON.stringify({ decodedAt: s2.t && rel(s2.t), presence: s2.presence, bubble: validBubble }));
    const gapB = s3.t - s2.t;
    check("wrong-key frame inside the 8 s window keeps the banner hidden (presence shows the unreadable line)",
      dec[2].ok === false && s3.presence === UNREADABLE && s3.bannerHidden === true && s3.incoming === 1 && s2.bannerHidden === true && gapB > 0 && gapB < 8000,
      `decoded ${Math.round(gapB)} ms after the valid frame` + JSON.stringify({ at: rel(s3.t), presence: s3.presence, bannerHidden: s3.bannerHidden }));
    const echoDec = dec[3], nextDec = dec[4];
    const between = states.filter((s) => s.t > echoDec.t && s.t < nextDec.t);
    check("frame carrying our own outgoing msgId opens (ok) but changes no presence, banner or thread state",
      !!sentState && sentState.id === String(ECHO_ID) && echoDec.ok === true && echoDec.t > s3.t && echoDec.t < nextDec.t && between.length === 0 && states.length === 5 && s4.incoming === 1 && !(s3.presence || "").includes("PHANTOM"),
      JSON.stringify({ outgoingId: sentState && sentState.id, echoFrameAt: rel(echoDec.t), echoOpen: echoDec.ok, nextFrameAt: rel(nextDec.t), stateChangesInBetween: between.length, statesLogged: states.length }));
    const gapC = s4.t - s2.t;
    check("wrong-key frame after ≥ 8 s re-shows the banner",
      dec[4].ok === false && s4.presence === UNREADABLE && s4.bannerHidden === false && s4.incoming === 1 && gapC >= 8000,
      `decoded ${Math.round(gapC)} ms after the valid frame` + JSON.stringify({ at: rel(s4.t), presence: s4.presence, bannerHidden: s4.bannerHidden }));

    // ---- 5a: Change room from the banner ----
    const snapStorage = () => p.evaluate(() => ({
      ls: Object.fromEntries(Object.keys(localStorage).sort().map((k) => [k, localStorage.getItem(k)])),
      ss: Object.fromEntries(Object.keys(sessionStorage).sort().map((k) => [k, sessionStorage.getItem(k)])),
    }));
    const before = await snapStorage();
    await p.click("#banner-change-room");
    await p.waitForSelector("#gate:not([hidden])");
    await p.waitForFunction(() => document.activeElement && document.activeElement.id === "join-code", null, { timeout: 2000 });
    const afterBanner = await p.evaluate((badge) => ({
      gateHidden: document.getElementById("gate").hidden, chatHidden: document.getElementById("chat").hidden,
      joinSelected: document.getElementById("gate-tab-join").getAttribute("aria-selected"), createSelected: document.getElementById("gate-tab-create").getAttribute("aria-selected"),
      joinTab: document.getElementById("gate-tab-join").tabIndex, createTab: document.getElementById("gate-tab-create").tabIndex,
      joinHidden: document.getElementById("gate-panel-join").hidden, createHidden: document.getElementById("gate-panel-create").hidden,
      joinValue: document.getElementById("join-code").value, focus: document.activeElement.id,
      bannerHidden: document.getElementById("room-banner").hidden, presence: document.getElementById("presence").textContent,
      badge: document.getElementById("room-badge-text").textContent, bannerThis: document.getElementById("banner-this-room").textContent,
      settingsBadge: document.getElementById("settings-badge-text").textContent, oldBadgeInDom: document.documentElement.outerHTML.includes(`Room ${badge}`),
      messages: document.querySelectorAll(".msg").length,
    }), ROOM_BADGE.toUpperCase());
    const after = await snapStorage();
    check("banner Change room: gate opens on Join with an empty, focused textarea, banner hidden, presence reset, chat hidden",
      !afterBanner.gateHidden && afterBanner.chatHidden && afterBanner.joinSelected === "true" && afterBanner.createSelected === "false" && afterBanner.joinTab === 0 && afterBanner.createTab === -1 &&
      !afterBanner.joinHidden && afterBanner.createHidden && afterBanner.joinValue === "" && afterBanner.focus === "join-code" && afterBanner.bannerHidden === true &&
      afterBanner.presence === "Waiting to hear the other phone." && afterBanner.messages === 0,
      JSON.stringify({ focus: afterBanner.focus, joinValue: afterBanner.joinValue, presence: afterBanner.presence, bannerHidden: afterBanner.bannerHidden }));
    check("banner Change room: the old room badge is cleared from the header, banner and Settings",
      afterBanner.badge === "Room 0000" && afterBanner.bannerThis === "Room 0000" && afterBanner.settingsBadge === "Room 0000" && afterBanner.oldBadgeInDom === false,
      JSON.stringify({ badge: afterBanner.badge, bannerThis: afterBanner.bannerThis, settingsBadge: afterBanner.settingsBadge, oldBadgeStillInDom: afterBanner.oldBadgeInDom }));
    const storedBefore = JSON.parse(before.ls["humgram.v2.rooms"] || "null");
    check("banner Change room deletes nothing from storage (room bucket with both messages + name untouched)",
      JSON.stringify(before.ls) === JSON.stringify(after.ls) && JSON.stringify(before.ss) === JSON.stringify(after.ss) &&
      !!storedBefore && !!storedBefore.rooms[ROOM_ID] && storedBefore.rooms[ROOM_ID].messages.length === 2 &&
      storedBefore.rooms[ROOM_ID].messages.some((m) => m.dir === "in" && m.text === VALID_TEXT) && after.ls["humgram.v2.name"] === "",
      JSON.stringify({ storageKeys: Object.keys(after.ls), changed: JSON.stringify(before.ls) !== JSON.stringify(after.ls), bucketMessages: storedBefore && storedBefore.rooms[ROOM_ID] ? storedBefore.rooms[ROOM_ID].messages.length : null }));

    // ---- 5b: Change room from Settings while a send is in flight -> persisted as cancelled ----
    await p.fill("#join-code", TEST_CODE);
    await p.press("#join-code", "Enter");
    await p.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
    await sendText(p, "In-flight on leaving");
    await p.waitForFunction(() => [...document.querySelectorAll(".msg--out")].some((m) => m.querySelector(".bubble__text")?.textContent === "In-flight on leaving" && m.querySelector(".status__text")?.textContent === "Waiting for receipt…"), null, { timeout: 8000 });
    const inflight = await outState(p, "In-flight on leaving");
    await p.click("#settings-btn");
    await p.waitForSelector("#settings-dialog[open]");
    await p.click("#settings-change-room");
    await p.waitForSelector("#gate:not([hidden])");
    await p.waitForFunction(() => !document.getElementById("settings-dialog").open, null, { timeout: 2000 });
    await p.waitForTimeout(80);
    const afterSettings = await p.evaluate((roomId) => {
      const d = JSON.parse(localStorage.getItem("humgram.v2.rooms"));
      const bucket = d.rooms[roomId];
      const m = bucket ? bucket.messages.find((x) => x.text === "In-flight on leaving") : null;
      return {
        chatHidden: document.getElementById("chat").hidden, createSelected: document.getElementById("gate-tab-create").getAttribute("aria-selected"), focus: document.activeElement.id,
        stored: m ? { dir: m.dir, status: m.status, id: String(m.id) } : null,
        bucketTexts: bucket ? bucket.messages.map((x) => `${x.dir}:${x.status || "-"}:${x.text}`) : [],
      };
    }, ROOM_ID);
    check("Settings Change room during 'Waiting for receipt…' persists that message as cancelled (nothing deleted)",
      !!inflight && inflight.status === "Waiting for receipt…" && inflight.act === "cancel" && afterSettings.chatHidden && afterSettings.createSelected === "true" && afterSettings.focus === "gate-tab-create" &&
      !!afterSettings.stored && afterSettings.stored.dir === "out" && afterSettings.stored.status === "cancelled" && afterSettings.stored.id === inflight.id && afterSettings.bucketTexts.length === 3,
      JSON.stringify({ inflightStatus: inflight && inflight.status, stored: afterSettings.stored, bucket: afterSettings.bucketTexts }));
    check("wrong-room + Change room scenario: no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally { await ctx.close().catch(() => {}); }
});

// ---------- 2: failure path (real retry / step-down ladder, no receipt ever) ----------
await section("failure path (no reply, step-down, reload hint)", async () => {
  const { ctx, p, errors } = await openSession(SILENT_URL);
  try {
    await p.evaluate(() => {
      window.__toasts = []; window.__lives = [];
      const t = document.getElementById("toast");
      new MutationObserver(() => {
        if (t.classList.contains("is-on") && t.textContent && window.__toasts.at(-1) !== t.textContent) window.__toasts.push(t.textContent);
      }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class"] });
      const l = document.getElementById("live");
      new MutationObserver(() => { if (l.textContent) window.__lives.push(l.textContent); }).observe(l, { childList: true, characterData: true, subtree: true });
    });
    await joinRoom(p, TEST_CODE);
    const stepToast = (t) => `Link noisy — stepped down to ${TIERS[t].name} (up to ${tierKbps(t).toFixed(1)} kbps)`;

    const t1Start = Date.now();
    await sendText(p, "Ping one");
    await p.waitForFunction((copy) => {
      const m = [...document.querySelectorAll(".msg--out")].find((li) => li.querySelector(".bubble__text")?.textContent === "Ping one");
      return m && (m.querySelector(".status__text")?.textContent || "").startsWith(copy);
    }, FAIL_COPY, { timeout: 120000 }); // ~31 s idle; audio runs in real time, so a loaded machine stretches it
    const firstMs = Date.now() - t1Start;
    await p.waitForTimeout(150);
    const first = await outState(p, "Ping one");
    const afterFirst = await p.evaluate(() => ({
      toasts: window.__toasts.slice(), lives: window.__lives.slice(), liveNow: document.getElementById("live").textContent,
      tier: document.getElementById("tier-name").textContent + " " + document.getElementById("tier-rate").textContent,
      bars: document.getElementById("tier-bars").dataset.tier, air: document.getElementById("air-label").textContent,
      storedTier: JSON.parse(localStorage.getItem("humgram.v2.tier") || "null"),
    }));
    check("first failure (no reply): exact status copy, failed ring, Retry button, live announcement, air back to listening",
      first.status === FAIL_COPY && first.btn === "Retry" && first.aria === "Retry sending this message" && first.act === "retry" && first.failedRing && first.state === "failed" &&
      afterFirst.liveNow === "Message failed — no reply." && afterFirst.air === "LISTENING",
      JSON.stringify({ status: first.status, after: firstMs + " ms", air: afterFirst.air }));
    check("first failure stepped the link down with the Standard then Safe toasts and leaves a Safe tier chip",
      afterFirst.toasts.includes(stepToast(1)) && afterFirst.toasts.includes(stepToast(0)) && afterFirst.toasts.indexOf(stepToast(1)) < afterFirst.toasts.indexOf(stepToast(0)) &&
      afterFirst.tier === `${TIERS[0].name} ${tierKbps(0).toFixed(1)}k` && afterFirst.bars === "0" && !!afterFirst.storedTier && afterFirst.storedTier.tier === 0 && afterFirst.storedTier.cooldown === 4,
      JSON.stringify({ toasts: afterFirst.toasts, tier: afterFirst.tier, storedTier: afterFirst.storedTier }));

    const t2Start = Date.now();
    await sendText(p, "Ping two");
    await p.waitForFunction(() => {
      const m = [...document.querySelectorAll(".msg--out")].find((li) => li.querySelector(".bubble__text")?.textContent === "Ping two");
      return m && /Still no reply\?/.test(m.querySelector(".status__text")?.textContent || "");
    }, null, { timeout: 120000 }); // ~15 s idle
    const secondMs = Date.now() - t2Start;
    await p.waitForTimeout(150);
    const second = await outState(p, "Ping two");
    const firstAgain = await outState(p, "Ping one");
    const liveAfter = await p.evaluate(() => ({ lives: window.__lives.slice(), liveNow: document.getElementById("live").textContent }));
    check("second failure gains the reload hint, keeps Retry, and announces 'Message failed — no reply.' again",
      second.status === FAIL_COPY + RELOAD_HINT && second.btn === "Retry" && second.aria === "Retry sending this message" && second.failedRing &&
      liveAfter.liveNow === "Message failed — no reply." && JSON.stringify(liveAfter.lives) === JSON.stringify(["Message failed — no reply.", "Message failed — no reply."]),
      JSON.stringify({ status: second.status, liveAnnouncements: liveAfter.lives, after: secondMs + " ms", firstBubbleStatus: firstAgain && firstAgain.status }));
    check("failure path: no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally { await ctx.close().catch(() => {}); }
});

// ---------- 3: persistence edges (LRU 10, legacy migration, earlier never rendered, storage full) ----------
await section("persistence edges (LRU, legacy migration, storage full)", async () => {
  const fakeIds = Array.from({ length: 11 }, (_, i) => (0xabc0000000000000n + BigInt(i + 1)).toString(16));
  const seededRooms = {
    v: 1,
    rooms: Object.fromEntries(fakeIds.map((id, i) => [id, {
      at: 1700000000000 + i * 1000, // increasing at: fakeIds[0] is the oldest, fakeIds[10] the newest
      messages: [{ id: 7000 + i, dir: "in", type: "text", text: `Old bucket ${i + 1}`, sender: "OLD-PEER", ts: 1690000000000 + i }],
    }])),
  };
  const legacyHistory = [
    { id: 9001, dir: "in", type: "text", text: "Legacy note ALPHA", sender: "LEGACY-PEER", ts: 1690000000000 },
    { id: 9002, dir: "out", type: "text", text: "Legacy note BRAVO", status: "delivered", ts: 1690000001000 },
  ];
  const LEGACY_NAME = "LEGACY-WREN";
  const seed = ({ rooms, history, callSign }) => {
    localStorage.clear();
    localStorage.setItem("humgram.v2.rooms", JSON.stringify(rooms));
    localStorage.setItem("humgram.v2.history", JSON.stringify(history));
    localStorage.setItem("humgram.v2.callSign", callSign);
  };
  const { ctx, p, errors } = await openSession(SILENT_URL, { init: seed, initArg: { rooms: seededRooms, history: legacyHistory, callSign: LEGACY_NAME } });
  try {
    const migrated = await p.evaluate(() => {
      const d = JSON.parse(localStorage.getItem("humgram.v2.rooms"));
      return {
        gateName: document.getElementById("gate-name").value, storedName: localStorage.getItem("humgram.v2.name"),
        callSign: localStorage.getItem("humgram.v2.callSign"), history: localStorage.getItem("humgram.v2.history"),
        roomKeys: Object.keys(d.rooms).length, earlierUnderRooms: "earlier" in d.rooms,
        earlier: d.earlier && { ids: d.earlier.messages.map((m) => m.id), texts: d.earlier.messages.map((m) => m.text), at: d.earlier.at },
      };
    });
    check("legacy call sign is adopted into name + the gate field; legacy history moves to earlier.messages and both legacy keys are removed on load",
      migrated.gateName === LEGACY_NAME && migrated.storedName === LEGACY_NAME && migrated.callSign === null && migrated.history === null &&
      migrated.roomKeys === 11 && !!migrated.earlier && JSON.stringify(migrated.earlier.ids) === "[9001,9002]" && migrated.earlier.texts[0] === "Legacy note ALPHA" &&
      migrated.earlier.texts[1] === "Legacy note BRAVO" && typeof migrated.earlier.at === "number" && !migrated.earlierUnderRooms,
      JSON.stringify(migrated));

    await joinRoom(p, TEST_CODE);
    await sendText(p, "Bucket write here");
    await p.waitForFunction(() => [...document.querySelectorAll(".msg--out")].some((m) => m.querySelector(".bubble__text")?.textContent === "Bucket write here"), null, { timeout: 3000 });
    const afterSend = await p.evaluate((roomId) => {
      const raw = localStorage.getItem("humgram.v2.rooms") || "";
      const d = JSON.parse(raw || "null");
      const keys = Object.keys(d.rooms);
      return {
        keys, count: keys.length, allHex: keys.every((k) => /^[0-9a-f]{16}$/.test(k)), hasCurrent: keys.includes(roomId),
        currentTexts: d.rooms[roomId] ? d.rooms[roomId].messages.map((m) => m.text) : [],
        earlier: d.earlier && { ids: d.earlier.messages.map((m) => m.id), texts: d.earlier.messages.map((m) => m.text), at: d.earlier.at },
        bubbles: [...document.querySelectorAll(".msg")].map((m) => ({ dir: m.classList.contains("msg--in") ? "in" : "out", text: m.querySelector(".bubble__text")?.textContent || "" })),
        incoming: document.querySelectorAll(".msg--in").length, emptyHidden: document.getElementById("empty").hidden,
        threadText: document.getElementById("messages").textContent, rawHasCode: raw.includes("abandon"),
        legacy: { history: localStorage.getItem("humgram.v2.history"), callSign: localStorage.getItem("humgram.v2.callSign"), name: localStorage.getItem("humgram.v2.name") },
      };
    }, ROOM_ID);
    const keptFakes = fakeIds.filter((id) => afterSend.keys.includes(id));
    check("saving the first message keeps ≤10 room buckets incl. the current room and evicts the oldest buckets by `at`",
      afterSend.count === 10 && afterSend.allHex && afterSend.hasCurrent && !afterSend.keys.includes(fakeIds[0]) && !afterSend.keys.includes(fakeIds[1]) &&
      keptFakes.length === 9 && JSON.stringify(keptFakes) === JSON.stringify(fakeIds.slice(2)) && JSON.stringify(afterSend.currentTexts) === JSON.stringify(["Bucket write here"]) && !afterSend.rawHasCode,
      JSON.stringify({ count: afterSend.count, evicted: fakeIds.slice(0, 2), keptFakes: keptFakes.length, current: afterSend.currentTexts }));
    check("`earlier.messages` holds the legacy messages; nothing from `earlier` renders in the room; legacy keys stay gone",
      !!afterSend.earlier && JSON.stringify(afterSend.earlier.ids) === "[9001,9002]" && afterSend.bubbles.length === 1 && afterSend.incoming === 0 &&
      afterSend.bubbles[0].text === "Bucket write here" && afterSend.emptyHidden && !afterSend.threadText.includes("Legacy note") &&
      afterSend.legacy.history === null && afterSend.legacy.callSign === null && afterSend.legacy.name === LEGACY_NAME,
      JSON.stringify({ earlierIds: afterSend.earlier && afterSend.earlier.ids, bubbles: afterSend.bubbles, incoming: afterSend.incoming, emptyHidden: afterSend.emptyHidden }));

    // Storage-full: the next setItem throws once; the bubble must stay in memory and the toast must show.
    await p.evaluate(() => {
      window.__setItemThrows = 0;
      const orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function (...args) {
        if (window.__setItemThrows === 0) { window.__setItemThrows++; throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); }
        return orig.apply(this, args);
      };
    });
    await sendText(p, "Storage is full test");
    const FULL_TOAST = "Couldn't save chat history — this browser's storage is full.";
    await p.waitForFunction((msg) => {
      const t = document.getElementById("toast");
      return t.classList.contains("is-on") && t.textContent === msg;
    }, FULL_TOAST, { timeout: 4000 });
    const full = await p.evaluate((roomId) => {
      const t = document.getElementById("toast");
      const li = [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === "Storage is full test");
      const d = JSON.parse(localStorage.getItem("humgram.v2.rooms"));
      return {
        toast: t.textContent, toastOn: t.classList.contains("is-on"), toastInTopbar: t.parentElement.id === "topbar",
        bubble: !!li, status: li ? li.querySelector(".status__text")?.textContent : null, bubbleCount: document.querySelectorAll(".msg").length,
        storedTexts: d.rooms[roomId].messages.map((m) => m.text), throws: window.__setItemThrows,
      };
    }, ROOM_ID);
    check("a failed storage write keeps the bubble in memory and shows the storage-full toast once",
      full.toast === FULL_TOAST && full.toastOn && full.toastInTopbar && full.bubble && /^(Queued|Sending… [1-9]\d*s|Waiting for receipt…)$/.test(full.status || "") &&
      full.bubbleCount === 2 && full.throws === 1 && !full.storedTexts.includes("Storage is full test") && full.storedTexts.includes("Bucket write here"),
      JSON.stringify(full));
    check("persistence scenario: no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally { await ctx.close().catch(() => {}); }
});

// ---------- 4: cancel while waiting + queued second send ----------
await section("cancel while waiting + queue", async () => {
  const { ctx, p, errors } = await openSession(SILENT_URL);
  try {
    await joinRoom(p, TEST_CODE);
    await sendText(p, "Cancel me while waiting");
    await p.waitForFunction(() => [...document.querySelectorAll(".msg--out")].some((m) => m.querySelector(".bubble__text")?.textContent === "Cancel me while waiting" && m.querySelector(".status__text")?.textContent === "Waiting for receipt…"), null, { timeout: 8000 });
    const waiting = await outState(p, "Cancel me while waiting");
    await p.click(".msg--out .msg-action");
    await p.waitForFunction(() => document.querySelector(".msg--out .status__text")?.textContent === "Not sent — cancelled", null, { timeout: 3000 });
    await p.waitForFunction(() => document.getElementById("live").textContent === "Message cancelled. Not sent.", null, { timeout: 3000 });
    const cancelled = await outState(p, "Cancel me while waiting");
    const afterCancel = await p.evaluate((roomId) => {
      const d = JSON.parse(localStorage.getItem("humgram.v2.rooms") || "null");
      const m = d && d.rooms[roomId] ? d.rooms[roomId].messages.find((x) => x.text === "Cancel me while waiting") : null;
      return { air: document.getElementById("air-label").textContent, tier: document.getElementById("tier-bars").dataset.tier, storedStatus: m ? m.status : null };
    }, ROOM_ID);
    check("Cancel during 'Waiting for receipt…' turns the bubble to 'Not sent — cancelled' with Retry, live announcement, air back to listening, no link penalty",
      !!waiting && waiting.status === "Waiting for receipt…" && waiting.act === "cancel" && cancelled.status === "Not sent — cancelled" && cancelled.btn === "Retry" &&
      cancelled.aria === "Retry sending this message" && cancelled.act === "retry" && !cancelled.failedRing && cancelled.focused && afterCancel.air === "LISTENING" && afterCancel.tier === "2" && afterCancel.storedStatus === "cancelled",
      JSON.stringify({ waiting: waiting && waiting.status, cancelled: cancelled.status, air: afterCancel.air, tier: afterCancel.tier, storedStatus: afterCancel.storedStatus, focused: cancelled.focused }));
    await p.waitForTimeout(4000);
    const later = await outState(p, "Cancel me while waiting");
    const laterInfo = await p.evaluate((roomId) => {
      const d = JSON.parse(localStorage.getItem("humgram.v2.rooms") || "null");
      const m = d && d.rooms[roomId] ? d.rooms[roomId].messages.find((x) => x.text === "Cancel me while waiting") : null;
      return { live: document.getElementById("live").textContent, air: document.getElementById("air-label").textContent, storedStatus: m ? m.status : null, outs: document.querySelectorAll(".msg--out").length };
    }, ROOM_ID);
    check("the cancelled bubble stays cancelled 4 s later (no auto-retry, air idle, storage still cancelled)",
      !!later && later.status === "Not sent — cancelled" && later.btn === "Retry" && laterInfo.storedStatus === "cancelled" && laterInfo.live === "Message cancelled. Not sent." && laterInfo.air === "LISTENING" && laterInfo.outs === 1,
      JSON.stringify({ after4s: later && later.status, button: later && later.btn, air: laterInfo.air, storedStatus: laterInfo.storedStatus }));

    // Two quick sends: the second waits in the queue behind the first.
    await p.evaluate(() => { window.__aliveMarker = "same-document"; });
    await sendText(p, "Queue first message");
    await sendText(p, "Queue second message");
    await p.waitForFunction(() => {
      const get = (t) => [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === t);
      const a = get("Queue first message"), b = get("Queue second message");
      return a && b && /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(a.querySelector(".status__text")?.textContent || "") && b.querySelector(".status__text")?.textContent === "Queued";
    }, null, { timeout: 4000 });
    const firstQ = await outState(p, "Queue first message");
    const secondQ = await outState(p, "Queue second message");
    check("two quick sends: the first is active (Sending…/Waiting…) and the second shows exactly 'Queued' with no action button",
      ACTIVE_STATUS.test(firstQ.status) && firstQ.act === "cancel" && secondQ.status === "Queued" && secondQ.act === null && secondQ.btn === null,
      JSON.stringify({ first: firstQ.status, second: secondQ.status, secondAction: secondQ.act }));
    await p.locator(".msg--out", { hasText: "Queue first message" }).locator(".msg-action").click();
    await p.waitForFunction(() => {
      const get = (t) => [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === t);
      const a = get("Queue first message"), b = get("Queue second message");
      return a && b && a.querySelector(".status__text")?.textContent === "Not sent — cancelled" &&
        /^(Sending… [1-9]\d*s|Waiting for receipt…)$/.test(b.querySelector(".status__text")?.textContent || "") && b.querySelector(".msg-action")?.dataset.act === "cancel";
    }, null, { timeout: 5000 });
    const firstC = await outState(p, "Queue first message");
    const secondNow = await outState(p, "Queue second message");
    const alive = await p.evaluate(() => window.__aliveMarker);
    check("cancelling the first send activates the queued second one (Sending…/Waiting… with Cancel) without a page reload",
      firstC.status === "Not sent — cancelled" && ACTIVE_STATUS.test(secondNow.status) && secondNow.act === "cancel" && secondNow.btn === "Cancel" && secondNow.aria === "Cancel sending this message" && alive === "same-document",
      JSON.stringify({ first: firstC.status, second: secondNow.status, secondAria: secondNow.aria, secondAction: secondNow.act, documentMarker: alive }));
    check("cancel + queue scenario: no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally { await ctx.close().catch(() => {}); }
});

// ---------- 6: Create-room submit: mic blocked first, then allowed -> badge from the fresh code ----------
await section("create room: mic blocked then allowed", async () => {
  const { ctx, p, errors } = await openSession(SILENT_URL, { blockFirst: true });
  try {
    const MIC_BLOCKED = "Microphone blocked. Allow it for this page in browser settings, then try again.";
    const initial = await p.evaluate(() => ({ code: document.getElementById("create-code").textContent, gum: window.__gumCalls, createSelected: document.getElementById("gate-tab-create").getAttribute("aria-selected") }));
    const code1 = initial.code;
    await p.fill("#gate-name", "MIRA-22");
    await p.click("#create-go");
    await p.waitForSelector("#gate-error:not([hidden])", { timeout: 4000 });
    const blocked = await p.evaluate(() => {
      const err = document.getElementById("gate-error"), cta = document.getElementById("create-go");
      return {
        error: err.textContent, role: err.getAttribute("role"), underCta: err.getBoundingClientRect().top >= cta.getBoundingClientRect().bottom - 1,
        gum: window.__gumCalls, ctaDisabled: cta.disabled, ariaDisabled: cta.getAttribute("aria-disabled"), ariaBusy: cta.getAttribute("aria-busy"),
        label: document.getElementById("create-go-label").textContent, spinnerHidden: document.getElementById("create-go-spinner").hidden,
        nameDisabled: document.getElementById("gate-name").disabled, tabsDisabled: document.getElementById("gate-tab-create").disabled || document.getElementById("gate-tab-join").disabled,
        copyDisabled: document.getElementById("copy-code").disabled, name: document.getElementById("gate-name").value, code: document.getElementById("create-code").textContent,
        focus: document.activeElement.id, chatHidden: document.getElementById("chat").hidden,
      };
    });
    check("NotAllowedError on Create shows the mic-blocked copy under the CTA, re-enables the controls, keeps the name, drops the used code",
      blocked.error === MIC_BLOCKED && blocked.role === "alert" && blocked.underCta && blocked.gum === 1 && blocked.ctaDisabled === false && blocked.ariaDisabled === null &&
      blocked.ariaBusy === null && blocked.label === "Open room" && blocked.spinnerHidden && !blocked.nameDisabled && !blocked.tabsDisabled && !blocked.copyDisabled &&
      blocked.name === "MIRA-22" && blocked.code === "" && blocked.focus === "create-go" && blocked.chatHidden,
      JSON.stringify(blocked));
    // The used code was dropped on failure, so the next submit shows a fresh one without asking for the microphone again.
    await p.click("#create-go");
    await p.waitForFunction((old) => { const c = document.getElementById("create-code").textContent; return c !== "" && c !== old; }, code1, { timeout: 2000 });
    const fresh = await p.evaluate(() => ({ code: document.getElementById("create-code").textContent, gum: window.__gumCalls, chatHidden: document.getElementById("chat").hidden, createSelected: document.getElementById("gate-tab-create").getAttribute("aria-selected") }));
    const code2 = fresh.code;
    const words2 = code2.split(" ");
    check("submitting again after the failure shows a fresh 6-word code (different from the first) without another mic prompt",
      initial.createSelected === "true" && fresh.gum === 1 && fresh.chatHidden && fresh.createSelected === "true" && code2 !== code1 && words2.length === 6 && words2.every((w) => WORDLIST.includes(w)),
      JSON.stringify({ first: code1, fresh: code2, gumCalls: fresh.gum }));
    const derived = await deriveRoomKey(code2);
    await p.click("#create-go");
    await p.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
    await p.waitForTimeout(150);
    const opened = await p.evaluate((code) => ({
      badge: document.getElementById("room-badge-text").textContent, gum: window.__gumCalls, focus: document.activeElement.id,
      storedName: localStorage.getItem("humgram.v2.name"), createCode: document.getElementById("create-code").textContent, joinCode: document.getElementById("join-code").value,
      gateErrorHidden: document.getElementById("gate-error").hidden,
      lsValues: Object.keys(localStorage).map((k) => localStorage.getItem(k) || ""), ssLen: sessionStorage.length,
      htmlHasCode: document.documentElement.outerHTML.includes(code), textHasCode: document.body.innerText.includes(code),
      hash: location.hash, title: document.title, url: location.href,
    }), code2);
    check("Create with the microphone allowed opens the chat with the badge derived from the fresh code",
      opened.badge === `Room ${derived.badge.toUpperCase()}` && /^[0-9a-f]{4}$/.test(derived.badge) && opened.gum === 2 && opened.focus === "chat-title" &&
      opened.storedName === "MIRA-22" && opened.createCode === "" && opened.joinCode === "" && opened.gateErrorHidden,
      JSON.stringify({ badge: opened.badge, expected: `Room ${derived.badge.toUpperCase()}`, gumCalls: opened.gum, focus: opened.focus }));
    check("the Create room code is nowhere in storage, URL or DOM once the chat is open",
      !opened.lsValues.some((v) => v.includes(code2)) && opened.ssLen === 0 && !opened.htmlHasCode && !opened.textHasCode &&
      opened.hash === "" && !opened.url.includes(encodeURIComponent(code2)) && !opened.title.includes(code2),
      JSON.stringify({ storageValues: opened.lsValues.length, htmlHasCode: opened.htmlHasCode, textHasCode: opened.textHasCode, sessionLen: opened.ssLen }));
    check("create-room scenario: no console errors or exceptions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } finally { await ctx.close().catch(() => {}); }
});

await browser.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.rmSync(wavPath, { force: true }); // served only during the run; regenerated on the next one
for (const f of extraWavs) fs.rmSync(f, { force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed`);
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({
  base: BASE, results, consoleErrors, sections,
  fixture: {
    rate: RATE, jpegBytes: jpeg.length, seconds: fixture.seconds, textChunks: fixture.textChunks, photoChunks: fixture.photoChunks, voiceChunks: fixture.voiceChunks, badge: ROOM_BADGE, roomId: ROOM_ID,
    wrongRoomSeconds: wrongFixture.seconds,
  },
}, null, 2));
process.exit(failed.length ? 1 : 0);
