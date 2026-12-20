// Humgram link protocol: inner frame layout, chunk planning, reassembly, receipts and the adaptive link ladder.
// Pure JS, no DOM, no crypto: crypto.js seals and opens the wire bytes this file describes.
//
// On the wire every modem payload is filled by an encrypted frame (see crypto.js):
//   wire(capacity bytes) = iv(12) || AES-256-GCM ciphertext+tag(capacity - 12)
// and the ciphertext decrypts to an inner frame:
//   inner = header(18) || name(nameLen) || chunk data(chunkLen) || zero padding

export const TYPE = { TEXT: 1, PHOTO: 2, RECEIPT: 3, VOICE: 4 };

export const INNER_HEADER_LEN = 18;
export const INNER_MAGIC0 = 0x48; // "H"
export const INNER_MAGIC1 = 0x47; // "G"
export const INNER_VERSION = 2;
export const NAME_MAX = 24; // UTF-8 bytes; older v2 builds capped at 9 and drop longer names
export const WIRE_OVERHEAD = 12 + 16; // AES-GCM IV + tag
export const FRAME_OVERHEAD = WIRE_OVERHEAD + INNER_HEADER_LEN + 1; // + one name-length byte: 47 bytes
export const MAX_TOTAL = 65000;

export const RECEIPT_MODE = 32; // 4 symbols, QPSK 3/16: 48 B capacity, 1.09 s on air
export const RECEIPT_CAPACITY = 48;
export const RECEIPT_CT_LEN = RECEIPT_CAPACITY - WIRE_OVERHEAD; // 20 bytes: header + 2 spare
export const RECEIPT_TIMEOUT_MS = 2600;
export const RECEIPT_AIRTIME = 1.25; // receipt airtime + turnaround, for estimates

// Voice note containers: first payload byte is the format code.
export const AUDIO_FORMATS = { 1: "audio/webm", 2: "audio/mp4", 3: "audio/ogg", 4: "audio/wav" };
export function audioFormatForMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("webm")) return 1;
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return 2;
  if (m.includes("ogg")) return 3;
  if (m.includes("wav")) return 4;
  return 1;
}

export const SYMBOL_STEPS = [4, 8, 16, 32, 64, 128, 256];
const FRAME_SYMBOL_SECONDS = 41 / 300; // one symbol + guard interval

export function frameDuration(symbols) {
  return (symbols + 4) * FRAME_SYMBOL_SECONDS; // lead-in noise + 2 sync + preamble + payload
}

// Effective payload per symbol for each ROBUSTO efficiency index (its mode table).
export const TIERS = [
  { name: "Safe", idx: 4, pps: 32, detail: "QPSK 8/16" },
  { name: "Standard", idx: 10, pps: 64, detail: "QAM16 8/16" },
  { name: "Fast", idx: 12, pps: 80, detail: "QAM16 10/16" },
  { name: "Turbo", idx: 17, pps: 132, detail: "QAM64 11/16" },
  { name: "Ludicrous", idx: 19, pps: 156, detail: "QAM64 13/16" },
];
export const START_TIER = 2; // Fast
export const PROMOTE_AFTER = 2; // clean deliveries in a row
export const COOLDOWN_DELIVERIES = 4; // after a step-down, wait this many clean sends before climbing again

export function log2Symbols(symbols) {
  const n = Math.log2(symbols / 2);
  if (!Number.isInteger(n) || n < 1 || n > 7) throw new Error(`bad symbol count ${symbols}`);
  return n;
}

// Smallest allowed symbol count that can carry needBytes at pps bytes/symbol.
export function symbolsFor(pps, needBytes) {
  for (const s of SYMBOL_STEPS) if (s * pps >= needBytes) return s;
  throw new Error(`${needBytes} bytes do not fit any frame at ${pps} B/symbol`);
}

export function modeFor(pps, idx, needBytes) {
  return (log2Symbols(symbolsFor(pps, needBytes)) << 5) | idx;
}

// Data bytes one frame of `symbols` can carry for a sender name of nameLen bytes.
export function chunkCapacity(pps, symbols, nameLen) {
  return symbols * pps - FRAME_OVERHEAD - nameLen;
}

// Splits totalLen bytes into chunks and picks the frame sizes that finish soonest on this tier
// (each candidate chunk size is scored with the real per-frame airtime plus one receipt).
export function planMessage(tierIndex, totalLen, nameLen = 0) {
  const tier = TIERS[tierIndex];
  if (!tier) throw new Error(`unknown tier ${tierIndex}`);
  if (!Number.isInteger(totalLen) || totalLen < 0 || totalLen > MAX_TOTAL) throw new Error(`message of ${totalLen} bytes out of range`);
  if (!Number.isInteger(nameLen) || nameLen < 0 || nameLen > NAME_MAX) throw new Error(`name of ${nameLen} bytes out of range`);

  const overhead = FRAME_OVERHEAD + nameLen;
  let best = null;
  for (const symbols of SYMBOL_STEPS) {
    const cap = symbols * tier.pps - overhead;
    if (cap < 0) continue;
    const count = totalLen === 0 ? 1 : Math.ceil(totalLen / cap);
    const lastLen = totalLen === 0 ? 0 : totalLen - (count - 1) * cap;
    if (lastLen > cap) continue;
    const lastSymbols = symbolsFor(tier.pps, lastLen + overhead);
    const seconds = (count - 1) * (frameDuration(symbols) + RECEIPT_AIRTIME) + frameDuration(lastSymbols) + RECEIPT_AIRTIME;
    if (!best || seconds < best.seconds - 1e-9) {
      best = { symbols, count, lastLen, lastSymbols, seconds };
    }
  }
  if (!best) throw new Error("no frame fits that message");

  const chunks = [];
  let offset = 0;
  for (let i = 0; i < best.count; i++) {
    const last = i === best.count - 1;
    const symbols = last ? best.lastSymbols : best.symbols;
    const length = last ? best.lastLen : best.symbols * tier.pps - overhead;
    const capacity = symbols * tier.pps;
    chunks.push({
      index: i, count: best.count, offset, length, symbols,
      mode: (log2Symbols(symbols) << 5) | tier.idx,
      capacity, ctLen: capacity - WIRE_OVERHEAD,
      duration: frameDuration(symbols), capacityBytes: capacity - FRAME_OVERHEAD - nameLen,
    });
    offset += length;
  }
  return { tier: tierIndex, totalLen, nameLen, count: best.count, chunks, seconds: best.seconds };
}

export function estimateSeconds(tierIndex, totalLen, nameLen = 0) {
  return planMessage(tierIndex, totalLen, nameLen).seconds;
}

let tierKbpsCache = null;
// Steady-state peak rate including one receipt per frame (for the link chip and settings text).
export function tierKbps(tierIndex) {
  if (!tierKbpsCache) {
    tierKbpsCache = TIERS.map((tier) => {
      let best = 0;
      for (const s of [64, 128, 256]) {
        const data = s * tier.pps - FRAME_OVERHEAD - 6;
        if (data <= 0) continue;
        best = Math.max(best, (data * 8) / ((frameDuration(s) + RECEIPT_AIRTIME) * 1000));
      }
      return best;
    });
  }
  return tierKbpsCache[tierIndex];
}

const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// UI helper: coerce to string, strip Unicode Cc/Cf chars, trim, and measure UTF-8 bytes for the NAME_MAX gate.
// Empty stays "" here; callers display "Guest". No case folding.
export function cleanDisplayName(raw) {
  const name = String(raw ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  const bytes = encoder.encode(name).length;
  return { name, bytes, tooLong: bytes > NAME_MAX };
}

// Lays out an inner frame (header + name + data + zero pad) into ctLen bytes.
export function buildInner(frame, ctLen) {
  const type = frame.type;
  const nameBytes = encoder.encode(frame.name || "");
  const data = frame.data || EMPTY;
  if (nameBytes.length > NAME_MAX) throw new Error(`name of ${nameBytes.length} UTF-8 bytes exceeds ${NAME_MAX}`);
  if (type === TYPE.RECEIPT && (nameBytes.length || data.length)) throw new Error("receipt carries no name or data");
  if (type !== TYPE.RECEIPT && type !== TYPE.TEXT && type !== TYPE.PHOTO && type !== TYPE.VOICE) throw new Error("bad frame type");
  const need = INNER_HEADER_LEN + nameBytes.length + data.length;
  if (ctLen < need) throw new Error(`inner frame needs ${need} bytes, slot is ${ctLen}`);
  if (data.length > 0xffff || frame.totalLen > MAX_TOTAL || frame.chunkIdx > 0xffff || frame.chunkCount > 0xffff) throw new Error("inner field out of range");
  const out = new Uint8Array(ctLen);
  const v = new DataView(out.buffer);
  out[0] = INNER_MAGIC0; out[1] = INNER_MAGIC1; out[2] = INNER_VERSION; out[3] = type;
  v.setUint32(4, frame.msgId >>> 0, true);
  v.setUint16(8, frame.chunkIdx || 0, true);
  v.setUint16(10, frame.chunkCount || 0, true);
  v.setUint16(12, data.length, true);
  v.setUint16(14, frame.totalLen || 0, true);
  out[16] = nameBytes.length;
  out[17] = 0; // reserved flags
  out.set(nameBytes, INNER_HEADER_LEN);
  out.set(data, INNER_HEADER_LEN + nameBytes.length);
  return out;
}

export function buildDataFrame({ type, msgId, chunkIdx, chunkCount, totalLen, name, data }, ctLen) {
  return buildInner({ type, msgId, chunkIdx, chunkCount, totalLen, name, data }, ctLen);
}

export function buildReceipt(msgId, nextExpected) {
  return buildInner({ type: TYPE.RECEIPT, msgId, chunkIdx: nextExpected, chunkCount: 0, totalLen: 0, name: "", data: EMPTY }, RECEIPT_CT_LEN);
}

// Parses decrypted inner bytes; returns null for anything malformed.
export function parseInner(plain) {
  if (!plain || plain.length < INNER_HEADER_LEN) return null;
  if (plain[0] !== INNER_MAGIC0 || plain[1] !== INNER_MAGIC1 || plain[2] !== INNER_VERSION) return null;
  const type = plain[3];
  if (type !== TYPE.TEXT && type !== TYPE.PHOTO && type !== TYPE.RECEIPT && type !== TYPE.VOICE) return null;
  const v = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const msgId = v.getUint32(4, true);
  const chunkIdx = v.getUint16(8, true);
  const chunkCount = v.getUint16(10, true);
  const chunkLen = v.getUint16(12, true);
  const totalLen = v.getUint16(14, true);
  const nameLen = plain[16];
  if (nameLen > NAME_MAX) return null;
  if (type === TYPE.RECEIPT) {
    if (chunkLen !== 0 || totalLen !== 0 || nameLen !== 0) return null;
    return { type, msgId, nextExpected: chunkIdx, chunkIdx, chunkCount, chunkLen, totalLen, name: "", data: EMPTY };
  }
  if (totalLen > MAX_TOTAL || chunkCount < 1 || chunkIdx >= chunkCount || chunkLen > totalLen) return null;
  if (chunkLen === 0 && chunkCount > 1) return null;
  if (INNER_HEADER_LEN + nameLen + chunkLen > plain.length) return null;
  const name = decoder.decode(plain.subarray(INNER_HEADER_LEN, INNER_HEADER_LEN + nameLen));
  const data = plain.subarray(INNER_HEADER_LEN + nameLen, INNER_HEADER_LEN + nameLen + chunkLen);
  return { type, msgId, chunkIdx, chunkCount, chunkLen, totalLen, name, data };
}

// Reassembles decrypted chunks per msgId. Sender uses stop-and-wait, so chunks mostly arrive in order;
// duplicates (lost receipt), out-of-order frames and restarts (chunk 0 again after a tier downgrade) are handled.
export class Reassembler {
  constructor(maxTransfers = 16, maxCompleted = 256) {
    this.transfers = new Map();
    this.completed = new Map();
    this.maxTransfers = maxTransfers;
    this.maxCompleted = maxCompleted;
  }

  add(frame) {
    const { msgId, type, chunkIdx, chunkCount, totalLen, data, name } = frame;
    if (this.completed.has(msgId)) {
      return { ackNext: this.completed.get(msgId), complete: false, duplicate: true };
    }
    let t = this.transfers.get(msgId);
    if (chunkIdx === 0) {
      const same = t && t.info.type === type && t.info.chunkCount === chunkCount && t.info.totalLen === totalLen;
      if (!same) {
        if (t) this.transfers.delete(msgId);
        t = { info: { type, chunkCount, totalLen, name }, chunks: new Array(chunkCount), next: 0 };
        if (this.transfers.size >= this.maxTransfers) this.transfers.delete(this.transfers.keys().next().value);
        this.transfers.set(msgId, t);
      }
    }
    if (!t) return { ackNext: 0, complete: false, missingStart: true };
    if (chunkIdx >= t.info.chunkCount || data.length > t.info.totalLen) return { ackNext: t.next, complete: false, invalid: true };
    t.chunks[chunkIdx] = data.slice();
    while (t.next < t.info.chunkCount && t.chunks[t.next]) t.next++;
    if (t.next === t.info.chunkCount) {
      let sum = 0;
      for (const c of t.chunks) sum += c.length;
      if (sum !== t.info.totalLen) {
        this.transfers.delete(msgId);
        return { ackNext: 0, complete: false, invalid: true };
      }
      const payload = new Uint8Array(sum);
      let off = 0;
      for (const c of t.chunks) { payload.set(c, off); off += c.length; }
      this.transfers.delete(msgId);
      this.completed.set(msgId, t.info.chunkCount);
      if (this.completed.size > this.maxCompleted) this.completed.delete(this.completed.keys().next().value);
      return { ackNext: t.next, complete: true, duplicate: false, msgId, type: t.info.type, name: t.info.name, totalLen: sum, payload };
    }
    return { ackNext: t.next, complete: false };
  }

  progress(msgId) {
    const t = this.transfers.get(msgId);
    if (!t) return null;
    let bytes = 0;
    for (let i = 0; i < t.next; i++) bytes += t.chunks[i].length;
    return { next: t.next, chunkCount: t.info.chunkCount, totalLen: t.info.totalLen, bytes };
  }
}

// Sender-side state machine for one message: send chunk, wait for receipt, retry, degrade tier, finish.
export class OutgoingJob {
  constructor({ msgId, type, payload, name, tierIndex }) {
    this.msgId = msgId >>> 0;
    this.type = type;
    this.payload = payload;
    this.name = name || "";
    this.nameLen = encoder.encode(this.name).length; // wire length is UTF-8 bytes, never UTF-16 .length
    if (this.nameLen > NAME_MAX) throw new Error(`name of ${this.nameLen} UTF-8 bytes exceeds ${NAME_MAX}`);
    this.tier = tierIndex;
    this.plan = planMessage(tierIndex, payload.length, this.nameLen);
    this.chunkIdx = 0;
    this.attempts = 1; // sends of the current chunk at the current tier (including the one in flight)
    this.retries = 0; // timeouts + restarts; 0 means first-attempt delivery
    this.state = "active"; // active | done | failed
  }

  get chunk() { return this.plan.chunks[this.chunkIdx]; }

  currentAction() {
    if (this.state !== "active") return { kind: this.state };
    const c = this.chunk;
    return {
      kind: "send", chunkIdx: c.index, chunkCount: c.count, mode: c.mode,
      capacity: c.capacity, ctLen: c.ctLen, symbols: c.symbols, duration: c.duration,
      offset: c.offset, length: c.length, payloadLength: this.payload.length,
    };
  }

  onAck(nextExpected) {
    if (this.state !== "active") return { kind: this.state };
    if (nextExpected >= this.plan.chunks.length) { this.state = "done"; return { kind: "done" }; }
    if (nextExpected === this.chunkIdx + 1) {
      this.chunkIdx++;
      this.attempts = 1;
      return this.currentAction();
    }
    if (nextExpected === 0 && this.chunkIdx > 0) { // receiver has no start: restart from chunk 0 at same tier
      this.chunkIdx = 0;
      this.attempts = 1;
      this.retries++;
      return this.currentAction();
    }
    return { kind: "wait" };
  }

  onTimeout() {
    if (this.state !== "active") return { kind: this.state };
    this.retries++;
    const maxAttempts = this.tier === 0 ? 4 : 2;
    if (this.attempts >= maxAttempts) {
      if (this.tier > 0) {
        this.tier--;
        this.plan = planMessage(this.tier, this.payload.length, this.nameLen);
        this.chunkIdx = 0;
        this.attempts = 1;
        return { ...this.currentAction(), degraded: true };
      }
      this.state = "failed";
      return { kind: "failed" };
    }
    this.attempts++;
    return this.currentAction();
  }
}

// Adaptive link speed: two clean deliveries in a row climb one tier; a step-down starts a cooldown so the
// link does not keep probing a tier that just failed.
export class LinkTier {
  constructor(tier = START_TIER, streak = 0, cooldown = 0) {
    this.tier = Math.min(Math.max(0, tier | 0), TIERS.length - 1);
    this.streak = Math.max(0, streak | 0);
    this.cooldown = Math.max(0, cooldown | 0);
  }

  onDelivered(clean) {
    if (!clean) { this.streak = 0; return { promoted: false, tier: this.tier }; }
    if (this.cooldown > 0) { this.cooldown--; this.streak = 0; return { promoted: false, tier: this.tier }; }
    this.streak++;
    if (this.streak >= PROMOTE_AFTER && this.tier < TIERS.length - 1) {
      this.tier++;
      this.streak = 0;
      return { promoted: true, tier: this.tier };
    }
    return { promoted: false, tier: this.tier };
  }

  onDegraded(tier) { this.tier = tier; this.streak = 0; this.cooldown = COOLDOWN_DELIVERIES; }
  onFailed() { this.streak = 0; }
}

export function formatSeconds(seconds) {
  if (!isFinite(seconds) || seconds < 0) return "";
  if (seconds < 10) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.floor(seconds / 60), s = Math.round(seconds % 60);
  return s ? `${m} min ${s} s` : `${m} min`;
}

export function formatVoiceDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
