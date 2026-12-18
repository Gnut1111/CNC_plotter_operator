// Realtime Hub: dùng cùng phiên đăng nhập với REST API.
const { WebSocketServer } = require("ws");
const { endSession, getSession, requestSessionId, sameOrigin, sessionContext } = require("./sessions");

const clients = new Set();
// Đóng hết tab/trình duyệt thì tự đăng xuất sau thời gian chờ. Tải lại trang hay mất mạng
// ngắn sẽ kết nối lại kịp và giữ phiên.
const LOGOUT_GRACE_MS = Number(process.env.LOGOUT_GRACE_MS || 30_000);
const leaveTimers = new Map();

function hasSocket(sessionId) {
  for (const ws of clients) if (ws.sessionId === sessionId) return true;
  return false;
}

function scheduleLogout(sessionId) {
  if (!sessionId || leaveTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    leaveTimers.delete(sessionId);
    if (!hasSocket(sessionId)) endSession(sessionId);
  }, LOGOUT_GRACE_MS);
  timer.unref();
  leaveTimers.set(sessionId, timer);
}

function activeSession(ws) {
  const session = getSession(ws.sessionId);
  if (session) return session;
  clients.delete(ws);
  ws.close(4001, "unauthorized");
}

function attach(httpServer, trustProxy) {
  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    maxPayload: 1024,
    verifyClient: ({ req, secure }, done) => {
      const forwarded = trustProxy(req.socket.remoteAddress) && req.headers["x-forwarded-proto"]?.split(",")[0].trim();
      const allowed = Boolean(req.headers.origin) && sameOrigin(req, secure || forwarded === "https" ? "https" : "http");
      done(allowed, 403);
    },
  });
  wss.on("connection", (ws, req) => {
    ws.on("error", () => ws.terminate());
    ws.sessionId = requestSessionId(req);
    const session = activeSession(ws);
    if (!session) return;
    if (new URL(req.url, "http://localhost").searchParams.get("context") !== sessionContext(ws.sessionId)) {
      ws.close(4001, "unauthorized");
      return;
    }
    clients.add(ws);
    clearTimeout(leaveTimers.get(ws.sessionId));
    leaveTimers.delete(ws.sessionId);
    ws.on("close", () => {
      clients.delete(ws);
      if (!hasSocket(ws.sessionId)) scheduleLogout(ws.sessionId);
    });
    ws.send(JSON.stringify({ type: "hello" }));
  });
  const timer = setInterval(() => {
    for (const ws of clients) activeSession(ws);
  }, 1000);
  timer.unref();
  wss.once("close", () => clearInterval(timer));
}

/**
 * Gửi sự kiện. Nếu có userId thì chỉ gửi cho chủ sở hữu + admin, ngược lại gửi tất cả.
 */
function emit(type, data, userId = null) {
  const msg = JSON.stringify({ type, data, ts: Date.now() });
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    const user = activeSession(ws);
    if (!user || (userId !== null && user.id !== userId && user.role !== "admin")) continue;
    ws.send(msg);
  }
}

module.exports = { attach, emit };
