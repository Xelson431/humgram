// Browser end-to-end check for Humgram. Feeds Chromium a WAV fixture of real encrypted frames (text, photo,
// voice note), drives the UI with Playwright, exercises recording a voice note, and saves screenshots.
// Usage: NODE_PATH=$(npm root -g) node tests/e2e/browser_check.mjs [--out DIR] [--base URL]
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createModem, MODEM_CALLSIGN } from "../../js/modem.js";
import { deriveKey, seal } from "../../js/crypto.js";
import {
  TYPE, TIERS, planMessage, buildDataFrame, buildReceipt, parseInner, RECEIPT_CAPACITY,
} from "../../js/protocol.js";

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
const TEST_PASS = "amber lantern 42";
const TEXT = "Hello from the air! This text rode in on sound.";
const TEXT_ID = 4242;
const PHOTO_ID = 4343;
const VOICE_ID = 4444;
const PEER = "WREN-27";
const ME = "KITE-31";
const TIER = 3; // Turbo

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
  const plan = planMessage(TIER, payload.length, name.length);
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

async function buildFixture(jpeg) {
  const key = await deriveKey(TEST_PASS); // same 600k KDF the browser uses
  const silence = (s) => new Float32Array(Math.round(s * RATE));
  const textBytes = new TextEncoder().encode(TEXT);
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
    photoDuration: photo.chunks.reduce((s, c) => s + c.duration, 0),
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "humgram-e2e-"));
const probe = await probeBrowser();
RATE = [44100, 48000].includes(probe.defaultRate) ? probe.defaultRate : 48000;
await makeFixtureModem();
const jpeg = probe.jpeg;
const jpegPath = path.join(tmpDir, "photo.jpg");
fs.writeFileSync(jpegPath, jpeg);
const fixture = await buildFixture(jpeg);
const wavPath = path.join(OUT, "fake-mic.wav"); // inside the served tree so the page can fetch it
writeWav16(wavPath, fixture.samples);
console.log(`fixture: rate ${RATE} Hz, jpeg ${jpeg.length} B, chunks text/photo/voice ${fixture.textChunks}/${fixture.photoChunks}/${fixture.voiceChunks}, wav ${fixture.seconds.toFixed(1)} s`);

const browser = await chromium.launch({
  headless: true,
  args: ["--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
const page = await context.newPage();
// Replace the microphone with a looping stream of our encoded fixture, delivered through the same
// getUserMedia -> MediaStreamSource -> AudioWorklet path a real microphone takes.
const wavUrl = new URL("tests/e2e/out/fake-mic.wav", BASE).href;
await page.addInitScript(({ wavUrl, rate }) => {
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  let streamPromise = null;
  async function openFixtureMic() {
    const ctx = new AudioContext().sampleRate === rate ? new AudioContext() : new AudioContext({ sampleRate: rate });
    const data = await (await fetch(wavUrl)).arrayBuffer();
    const buffer = await ctx.decodeAudioData(data);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const dest = ctx.createMediaStreamDestination();
    source.connect(dest);
    await ctx.resume().catch(() => {});
    source.start();
    return dest.stream;
  }
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (constraints && constraints.audio) {
      if (!streamPromise) streamPromise = openFixtureMic();
      return streamPromise;
    }
    return original(constraints);
  };
}, { wavUrl, rate: RATE });
const consoleErrors = [];
page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
page.on("pageerror", (err) => consoleErrors.push("pageerror: " + err.message));

await page.goto(BASE, { waitUntil: "load" });
await page.waitForTimeout(300);
check("gate is visible at load", await page.isVisible("#gate"));
check("chat is hidden at load", !(await page.isVisible("#chat")));
const callSign = await page.inputValue("#gate-call-sign");
check("call sign is pre-filled", /^[A-Z]+-\d+$/.test(callSign), callSign);
check("passphrase field starts empty", (await page.inputValue("#gate-passphrase")) === "", "no passphrase stored before going on air");
check("title carries the brand", /Humgram/.test(await page.title()), await page.title());
await page.screenshot({ path: path.join(OUT, "01-gate-mobile.png") });

// short passphrase is refused before touching the microphone
await page.fill("#gate-call-sign", ME);
await page.fill("#gate-passphrase", "short");
await page.click("#gate-go");
await page.waitForSelector("#gate-error:not([hidden])");
const gateErr = await page.textContent("#gate-error");
check("short passphrase is refused with a clear message", /at least 8 characters/.test(gateErr), gateErr);

// ---------- go on air (fake microphone delivers the fixture audio) ----------
await page.fill("#gate-passphrase", TEST_PASS);
await page.click("#gate-go");
await page.waitForSelector("#chat:not([hidden])", { timeout: 20000 });
check("go on air opens the chat", true);
const head = await page.evaluate(() => ({
  status: document.getElementById("status-text").textContent,
  air: document.getElementById("air-label").textContent,
  me: document.getElementById("me-chip").textContent,
  tier: document.getElementById("tier-name").textContent + " " + document.getElementById("tier-rate").textContent,
  cipher: document.getElementById("cipher-chip").textContent.trim(),
  bars: document.getElementById("tier-bars").dataset.tier,
}));
check("status shows listening on air", /listening/i.test(head.status + " " + head.air), JSON.stringify(head));
check("own call sign shown in header", head.me === ME, head.me);
check("default link tier is Fast and the sealed badge shows", head.tier.startsWith("Fast") && head.bars === "2" && /sealed/i.test(head.cipher), JSON.stringify(head));

const t0 = Date.now();
await page.waitForSelector(".bubble--in .bubble__text", { timeout: 45000 });
const gotText = await page.textContent(".bubble--in .bubble__text");
const sender = await page.textContent(".bubble--in .bubble__sender");
check("encrypted text decoded from fake microphone", gotText === TEXT, `after ${((Date.now() - t0) / 1000).toFixed(1)} s: "${gotText}"`);
check("sender name decoded from inside the ciphertext", sender === PEER, sender);
await page.screenshot({ path: path.join(OUT, "02-chat-text-mobile.png") });

await page.waitForSelector(".msg--in .bubble__img", { timeout: 60000 });
const imgInfo = await page.evaluate(() => {
  const img = document.querySelector(".msg--in .bubble__img");
  return { complete: img.complete, w: img.naturalWidth, h: img.naturalHeight, prefix: img.src.slice(0, 23), alt: img.alt };
});
check("encrypted photo decoded from fake microphone", imgInfo.complete && imgInfo.w > 0 && imgInfo.prefix === "data:image/jpeg;base64,", JSON.stringify(imgInfo));
check("photo has alt text", /Photo from WREN-27/.test(imgInfo.alt), imgInfo.alt);

await page.waitForSelector(".msg--in .voice__audio", { timeout: 60000 });
const voiceInfo = await page.evaluate(() => {
  const a = document.querySelector(".msg--in .voice__audio");
  return { src: a.src.slice(0, 22), controls: a.controls, label: a.getAttribute("aria-label"), tag: a.closest(".bubble").querySelector(".voice__label").textContent };
});
check("encrypted voice note decoded and playable", voiceInfo.src.startsWith("data:audio/wav;base64,") && voiceInfo.controls, JSON.stringify(voiceInfo));
check("voice note is labelled for screen readers", /Voice note from WREN-27/.test(voiceInfo.label), voiceInfo.label);
await page.waitForTimeout(700);
await page.screenshot({ path: path.join(OUT, "03-chat-all-mobile.png") });

// repeated loops of the fake mic must not duplicate messages
await page.waitForTimeout(1200);
const counts = await page.evaluate(() => ({
  text: [...document.querySelectorAll(".bubble__text")].filter((e) => e.textContent.startsWith("Hello from the air")).length,
  images: document.querySelectorAll(".msg--in .bubble__img").length,
  voices: document.querySelectorAll(".msg--in .voice__audio").length,
  bubbles: document.querySelectorAll(".msg").length,
}));
check("duplicate frames do not duplicate bubbles", counts.text === 1 && counts.images === 1 && counts.voices === 1 && counts.bubbles === 3, JSON.stringify(counts));
check("empty state hidden once messages exist", !(await page.isVisible("#empty")));

// ---------- settings dialog ----------
await page.click("#settings-btn");
await page.waitForSelector("#settings-dialog[open]");
const facts = await page.textContent("#link-facts-text");
check("settings dialog explains link and encryption", /Fast|Turbo|Ludicrous|Safe|Standard/.test(facts) && /locked with your passphrase/i.test(facts) && /kbps/.test(facts), facts.slice(0, 70) + "…");
const aboutLine = await page.textContent(".about-line");
check("settings credits the modem and crypto primitives", /ROBUSTO/.test(aboutLine) && /AES-256-GCM/.test(aboutLine), aboutLine.slice(0, 70));
check("settings prefilled with call sign", (await page.inputValue("#settings-call-sign")) === ME);
check("passphrase change field exists", await page.isVisible("#settings-passphrase"));
await page.screenshot({ path: path.join(OUT, "05-settings-dialog.png") });
await page.click("#settings-close");
await page.waitForFunction(() => !document.getElementById("settings-dialog").open);

// ---------- photo flow: pick a file, see confirmation, then cancel ----------
await page.setInputFiles("#photo-input", jpegPath);
await page.waitForSelector("#photo-dialog[open]", { timeout: 5000 });
const photoMeta = await page.textContent("#photo-meta");
check("photo preview shows size and airtime estimate", /KB/.test(photoMeta) && /about .* on /.test(photoMeta), photoMeta);
const previewOk = await page.evaluate(() => { const i = document.getElementById("photo-preview"); return i.complete && i.naturalWidth > 0; });
check("photo preview renders", previewOk);
await page.screenshot({ path: path.join(OUT, "06-photo-dialog.png") });
const beforeCancel = await page.locator(".msg").count();
await page.click("#photo-cancel");
await page.waitForFunction(() => !document.getElementById("photo-dialog").open);
check("cancelling the photo dialog leaves no message", (await page.locator(".msg").count()) === beforeCancel, `${beforeCancel} -> ${await page.locator(".msg").count()}`);

// ---------- voice note recording flow ----------
await page.waitForFunction(() => /listening/i.test(document.getElementById("status-text").textContent), null, { timeout: 8000 });
await page.click("#record-btn");
await page.waitForSelector("#recorder:not([hidden])", { timeout: 3000 });
check("record button switches the composer to a live recorder", await page.isVisible("#rec-stop"), "recorder visible");
await page.waitForTimeout(900);
await page.click("#rec-stop");
await page.waitForSelector("#audio-dialog[open]", { timeout: 5000 });
const audioMeta = await page.textContent("#audio-meta");
const audioPreview = await page.evaluate(() => { const a = document.getElementById("audio-preview"); return { src: a.src.slice(0, 5), controls: a.controls }; });
check("stopping a recording opens the voice note preview", /Voice note/.test(audioMeta) && /KB/.test(audioMeta) && /about .* on /.test(audioMeta) && audioPreview.src === "blob:" && audioPreview.controls, audioMeta.slice(0, 90));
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
await page.waitForSelector(".msg--out .voice__audio", { timeout: 3000 });
await page.waitForFunction(() => /(Sending|Awaiting receipt)/.test(document.querySelector(".msg--out .voice__audio").closest(".bubble").querySelector(".status").textContent), null, { timeout: 8000 });
const voiceOut = await page.evaluate(() => {
  const a = document.querySelector(".msg--out .voice__audio");
  return { src: a.src.slice(0, 22), label: a.closest(".bubble").querySelector(".voice__label").textContent, status: a.closest(".bubble").querySelector(".status").textContent };
});
check("recorded voice note is queued and sent as an outgoing bubble", /^data:audio\//.test(voiceOut.src) && /Voice note · \d+:\d\d/.test(voiceOut.label) && /(Sending|Awaiting receipt)/.test(voiceOut.status), JSON.stringify(voiceOut));
await page.waitForTimeout(300);

// queue a text behind the voice note (no receipt will come; just check states)
await page.fill("#msg-input", "Reply under way");
await page.press("#msg-input", "Enter");
await page.waitForSelector(".msg--out .bubble__text", { timeout: 3000 });
const outText = await page.textContent(".msg--out .bubble__text");
const textStatus = await page.evaluate(() => [...document.querySelectorAll(".msg--out")].find((m) => m.querySelector(".bubble__text")?.textContent === "Reply under way").querySelector(".status").textContent);
check("second outgoing message queues behind the first", outText === "Reply under way" && /(Queued|Sending|Awaiting receipt)/.test(textStatus), textStatus);
await page.waitForTimeout(200);
await page.screenshot({ path: path.join(OUT, "08-chat-voice-out-mobile.png") });

// ---------- layout checks ----------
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
await page.waitForTimeout(500);
await page.screenshot({ path: path.join(OUT, "09-chat-desktop.png") });
const wide = await page.evaluate(() => ({ w: document.querySelector(".app").getBoundingClientRect().width, doc: document.documentElement.scrollWidth - window.innerWidth }));
check("desktop layout is a centred phone-like frame", wide.w <= 760 && wide.doc <= 0, JSON.stringify(wide));

// reload: history persists, interrupted sends come back retryable, gate returns with passphrase remembered for the tab
await page.reload({ waitUntil: "load" });
await page.waitForTimeout(300);
const persisted = await page.evaluate(() => ({
  gateVisible: !document.getElementById("gate").hidden,
  bubbles: document.querySelectorAll(".msg").length,
  failed: document.querySelectorAll(".bubble--failed").length,
  retries: document.querySelectorAll(".retry").length,
  pass: document.getElementById("gate-passphrase").value,
}));
check("history persists across reload, interrupted sends come back retryable",
  persisted.gateVisible && persisted.bubbles === 5 && persisted.failed === 2 && persisted.retries === 2, JSON.stringify(persisted));
check("passphrase stays in the tab session only", persisted.pass === TEST_PASS, persisted.pass ? "prefilled" : "empty");

check("no console errors or exceptions", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
await browser.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.rmSync(wavPath, { force: true }); // served only during the run; regenerated on the next one

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed`);
fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ base: BASE, results, fixture: { ...fixture, samples: undefined }, consoleErrors }, null, 2));
process.exit(failed.length ? 1 : 0);
