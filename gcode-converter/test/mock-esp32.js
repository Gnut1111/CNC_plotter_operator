/* ESP32 giả lập để test giao tiếp web (không cần phần cứng).
   node test/mock-esp32.js [cổng=8081] [file .ino để lấy web nhúng]
   - POST /gcode  → 200 | 409 (busy)            (giống esp32s3_plotter.ino)
   - POST /cmd    → 200 | 409 (busy)            (theo bản vá: lệnh bị bỏ → 409)
   - POST /stop   → 200 | lỗi (stopFail: 500, stopHang: không trả lời)
   - GET  /       → trang web nhúng lấy từ chuỗi UI trong file .ino
   - GET  /_mock?busy=1&stopFail=0&stopHang=0  → đổi trạng thái giả lập
   - GET  /_log   → danh sách request đã nhận (JSON)
   CORS: Access-Control-Allow-Origin: * cho mọi phản hồi. */
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = +(process.argv[2] || 8081);
const INO = process.argv[3] || path.join(__dirname, "..", "esp32s3_plotter", "esp32s3_plotter.ino");
const state = { busy: false, stopFail: false, stopHang: false };
const received = [];

function uiHtml() {
  const s = fs.readFileSync(INO, "utf8");
  const a = s.indexOf('R"HTML(') + 7, b = s.indexOf(')HTML"', a);
  return s.substring(a, b);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, body, type = "text/plain") => {
    res.writeHead(code, { "Content-Type": type, "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true" });
    res.end(body);
  };
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "OPTIONS") return send(204, "");
    if (url.pathname === "/_mock") {
      for (const k of Object.keys(state)) if (url.searchParams.has(k)) state[k] = url.searchParams.get(k) === "1";
      return send(200, JSON.stringify(state), "application/json");
    }
    if (url.pathname === "/_log") return send(200, JSON.stringify(received), "application/json");
    if (url.pathname === "/" && req.method === "GET") return send(200, uiHtml(), "text/html; charset=utf-8");
    if (req.method !== "POST") return send(404, "not found");
    received.push({ t: Date.now(), path: url.pathname, body: body.length > 200 ? body.slice(0, 200) + `…(${body.length} B)` : body,
      bytes: Buffer.byteLength(body), state: Object.assign({}, state) });
    if (url.pathname === "/stop") {
      if (state.stopHang) return; // không trả lời → web phải timeout
      return state.stopFail ? send(500, "fail") : send(200, "ok");
    }
    if (url.pathname === "/cmd") return state.busy ? send(409, "busy") : send(200, "ok");
    if (url.pathname === "/gcode") {
      if (state.busy) return send(409, "busy: job running");
      if (!body.length) return send(400, "empty file");
      return send(200, "ok");
    }
    send(404, "not found");
  });
});
/* ---- WebSocket /ws tối giản (chỉ server → client, frame text) — giống broadcastStatus() ---- */
const crypto = require("crypto");
const wsClients = new Set();
function wsSend(sock, text) {
  const p = Buffer.from(text);
  const hdr = p.length < 126 ? Buffer.from([0x81, p.length])
    : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
  sock.write(Buffer.concat([hdr, p]));
}
server.on("upgrade", (req, sock) => {
  if (new URL(req.url, "http://x").pathname !== "/ws") return sock.destroy();
  const accept = crypto.createHash("sha1")
    .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  wsClients.add(sock);
  wsSend(sock, JSON.stringify({ status: "Idle", x: 0, y: 0, ready: true, ver: "mock" }));
  sock.on("data", () => {});
  sock.on("close", () => wsClients.delete(sock));
  sock.on("error", () => wsClients.delete(sock));
});
// GET /_ws?msg=<json>  → phát cho mọi client (vd. {"status":"Running 40%","x":100,"y":80,"ready":false})
const _origEmit = server.emit.bind(server);
server.emit = function (ev, req, res) {
  if (ev === "request" && req.url.startsWith("/_ws?")) {
    const msg = new URL(req.url, "http://x").searchParams.get("msg") || "";
    for (const s of wsClients) wsSend(s, msg);
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ sent: wsClients.size }));
  }
  return _origEmit(ev, req, res);
};

server.listen(PORT, "127.0.0.1", () => console.log(`mock ESP32 tại http://127.0.0.1:${PORT}/  (UI từ ${INO})`));
