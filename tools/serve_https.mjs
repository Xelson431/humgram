#!/usr/bin/env node
// LAN HTTPS static server for Humgram. Phones only allow microphone access on https:// (or localhost),
// so this serves the app on 0.0.0.0:8123 with a self-signed certificate that includes this Mac's LAN IP.
// Usage: node tools/serve_https.mjs [--port 8123]
import https from "node:https";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const PORT = Number(opt("port", "8123"));
const CERT_DIR = path.resolve(opt("cert", path.join(root, ".certs")));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wav": "audio/wav",
  ".ico": "image/x-icon",
  ".md": "text/markdown; charset=utf-8",
};

function lanAddresses() {
  const preferred = ["en0", "en1", "en2"];
  const names = Object.keys(os.networkInterfaces()).sort((a, b) => (preferred.indexOf(a) + 1 || 99) - (preferred.indexOf(b) + 1 || 99));
  const out = [];
  for (const name of names) {
    for (const info of os.networkInterfaces()[name] || []) {
      if (info.family === "IPv4" && !info.internal) out.push(info.address);
    }
  }
  return [...new Set(out)];
}

function ensureCert(addresses) {
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const keyPath = path.join(CERT_DIR, "key.pem");
  const certPath = path.join(CERT_DIR, "cert.pem");
  const stampPath = path.join(CERT_DIR, "sans.txt");
  const host = os.hostname().replace(/\.local$/, "");
  const sans = ["DNS:localhost", "IP:127.0.0.1", `DNS:${host}.local`, ...addresses.map((a) => `IP:${a}`)];
  const want = sans.join(",");
  if (fs.existsSync(keyPath) && fs.existsSync(certPath) && fs.existsSync(stampPath) && fs.readFileSync(stampPath, "utf8") === want) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }
  const cfgPath = path.join(CERT_DIR, "openssl.cnf");
  fs.writeFileSync(cfgPath, [
    "[req]", "distinguished_name=dn", "x509_extensions=ext", "prompt=no",
    "[dn]", `CN=Humgram LAN (${host})`,
    "[ext]", `subjectAltName=${want}`, "basicConstraints=critical,CA:FALSE",
    "keyUsage=digitalSignature,keyEncipherment", "extendedKeyUsage=serverAuth", "",
  ].join("\n"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365",
    "-keyout", keyPath, "-out", certPath, "-config", cfgPath], { stdio: "pipe" });
  fs.writeFileSync(stampPath, want);
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

const addresses = lanAddresses();
const tls = ensureCert(addresses);

const httpsServer = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      res.end();
      return;
    }
    let rel = decodeURIComponent(new URL(req.url, "https://localhost").pathname).replace(/^\/+/, "");
    if (rel === "" || rel.endsWith("/")) rel += "index.html";
    // never serve dotfiles/dot-directories (.certs holds the private key)
    if (rel.split("/").some((seg) => seg.startsWith("."))) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    let stat;
    try { stat = fs.statSync(file); } catch { stat = null; }
    if (!stat || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
    });
    if (req.method === "HEAD") { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Server error");
  }
});

// Plain http:// on the same port (phones type the bare IP and try http:// first) -> redirect to https://
const httpServer = http.createServer((req, res) => {
  const requestHost = String(req.headers.host || "").replace(/:\d+$/, "") || addresses[0] || "localhost";
  const location = `https://${requestHost}${PORT === 443 ? "" : ":" + PORT}${req.url || "/"}`;
  res.writeHead(301, { Location: location, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`Use ${location}\n`);
});

let internalPort = 0;

// One TCP port, two protocols: the first byte tells TLS (0x16 = ClientHello) from plain HTTP.
// TLS connections are piped to the HTTPS server on an ephemeral loopback port (so TLS sees the raw stream,
// including the peeked first chunk); plain HTTP is answered by the redirect server directly.
const front = net.createServer((socket) => {
  socket.on("error", () => socket.destroy());
  socket.once("data", (chunk) => {
    if (chunk[0] === 0x16) {
      const upstream = net.connect(internalPort, "127.0.0.1");
      upstream.on("error", () => socket.destroy());
      upstream.on("close", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      upstream.write(chunk);
      socket.pipe(upstream);
      upstream.pipe(socket);
    } else {
      socket.pause();
      socket.unshift(chunk);
      httpServer.emit("connection", socket);
      socket.resume();
    }
  });
});

front.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use — stop the other server (e.g. the old http.server) and try again.`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

// The HTTPS server listens on loopback only; the front door above is the public listener.
httpsServer.on("error", (err) => { console.error("https backend: " + err.message); process.exit(1); });
httpsServer.listen(0, "127.0.0.1", () => {
  internalPort = httpsServer.address().port;
  front.listen(PORT, "0.0.0.0", () => {
    console.log("Humgram is on the air over HTTPS (self-signed certificate).\n");
    console.log(`  on this Mac  : https://localhost:${PORT}/`);
    for (const addr of addresses) console.log(`  on your phone: https://${addr}:${PORT}/   (same Wi-Fi)`);
    console.log(`  bare ${addresses[0] || "IP"}:${PORT} on http:// is redirected to https:// automatically.`);
    console.log("\nThe phone will warn about the certificate once:");
    console.log("  iOS Safari     -> Show Details -> visit this website");
    console.log("  Android Chrome -> Advanced -> Proceed");
    console.log("The certificate lives in .certs/ and is regenerated automatically if your LAN IP changes.");
  });
});
