// Harrow relay. It only passes messages between players: it never sees or keeps a save.
// Nothing to install. Run it with:  node server.js
const http = require("http"), crypto = require("crypto");
const PORT = process.env.PORT || 8787, MAX = 4 << 20, LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const rooms = new Map(); let waiting = null, count = 0;

const server = http.createServer((q, r) => { r.writeHead(200, { "content-type": "text/plain" }); r.end("Harrow is awake.\n"); });
server.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"];
  if (!key || count >= 600) return sock.destroy();
  const ok = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + ok + "\r\n\r\n");
  sock.setNoDelay(true); count++;
  const c = { sock, room: null, id: -1, dead: false, seen: Date.now(), tries: 0, n: 0, tick: 0 };
  all.add(c);
  let buf = Buffer.alloc(0), parts = [], kind = 0, size = 0;
  sock.on("data", d => {
    buf = buf.length ? Buffer.concat([buf, d]) : d; c.seen = Date.now();
    while (!c.dead && buf.length >= 2) {
      const fin = buf[0] & 128, op = buf[0] & 15, masked = buf[1] & 128; let len = buf[1] & 127, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (!masked || len > MAX) return drop(c);
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4), body = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) body[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return drop(c);
      if (op === 9) { send(c, 10, body); continue; }
      if (op === 10) continue;
      if (op) { kind = op; parts = []; size = 0; }
      size += len; if (size > MAX) return drop(c);
      parts.push(body);
      if (fin) { const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts); parts = []; kind === 1 ? words(c, whole.toString()) : pass(c, whole); }
    }
  });
  sock.on("close", () => drop(c)); sock.on("error", () => drop(c));
});
const all = new Set();
function send(c, op, body) {
  if (c.dead) return;
  if (c.sock.writableLength > 16 << 20) return drop(c);          // hopelessly behind
  const n = body.length, head = n < 126 ? Buffer.from([128 | op, n]) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (n >= 126) { head[0] = 128 | op; if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); } else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); } }
  c.sock.write(head); c.sock.write(body);
}
const tell = (c, o) => send(c, 1, Buffer.from(JSON.stringify(o)));
function drop(c) {
  if (c.dead) return; c.dead = true; count--; all.delete(c); if (waiting === c) waiting = null; c.sock.destroy();
  const r = c.room; if (!r) return;
  r.p[c.id] = null;
  if (c.id === 0) { rooms.delete(r.code); for (const q of r.p) if (q) { q.room = null; tell(q, { err: "The host has gone." }); setTimeout(() => drop(q), 500); } }
  else for (const q of r.p) if (q) tell(q, { out: c.id });
}
function open(max) { let code; do { code = ""; for (let i = 0; i < 5; i++) code += LETTERS[crypto.randomInt(LETTERS.length)]; } while (rooms.has(code)); const r = { code, p: Array(max).fill(null), v: 0 }; rooms.set(code, r); return r; }
function sit(c, r, id, more) { r.p[id] = c; c.room = r; c.id = id; tell(c, { id, code: r.code, here: r.p.map((q, i) => q && i !== id ? i : -1).filter(i => i >= 0), ...more }); for (const q of r.p) if (q && q !== c) tell(q, { in: id }); }
function words(c, s) {
  let o; try { o = JSON.parse(s); } catch { return drop(c); }
  if (!o || c.room || typeof o !== "object") return;
  if (o.do === "host") { const r = open(3); r.v = o.v; sit(c, r, 0); }
  else if (o.do === "join") {
    if (++c.tries > 8) return drop(c);
    const r = rooms.get(String(o.code || "").toUpperCase()), id = r ? r.p.indexOf(null) : -1;
    if (!r || r.duel) tell(c, { err: "There is no farm with that code." });
    else if (r.v !== o.v) tell(c, { err: "You have different versions of the game." });
    else if (id < 1) tell(c, { err: "That farm is full." });
    else sit(c, r, id);
  } else if (o.do === "seek") {
    if (waiting && !waiting.dead && waiting !== c && waiting.v === o.v) { const w = waiting; waiting = null; const r = open(2); r.duel = true; r.v = o.v; sit(w, r, 0, { duel: true }); sit(c, r, 1, { duel: true }); }
    else { waiting = c; c.v = o.v; tell(c, { wait: true }); }
  }
}
// first byte: who it is for (255 = everybody else). It arrives with who it is from.
function pass(c, b) {
  if (!c.room || b.length < 2) return;
  const now = Date.now(); if (now - c.tick > 1000) { c.tick = now; c.n = 0; } if (++c.n > 400) return drop(c);
  const to = b[0]; b[0] = c.id;
  c.room.p.forEach((q, i) => { if (q && q !== c && (to === 255 || to === i)) send(q, 2, b); });
}
setInterval(() => { const t = Date.now(); for (const c of all) if (t - c.seen > 60000) drop(c); else send(c, 9, Buffer.alloc(0)); }, 20000);
server.listen(PORT, () => console.log("Harrow relay on port " + PORT));
