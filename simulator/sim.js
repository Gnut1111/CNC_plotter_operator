#!/usr/bin/env node
// Máy CNC giả lập qua MQTT — bản hiện thực tham chiếu của docs/mqtt-protocol.md.
// Dùng để demo/kiểm thử web + server khi chưa có phần cứng, và làm "máy thứ 2" cho TC10.
//
//   node sim.js --id sim-01 --token sim-01-token [--url mqtt://localhost:1883] [--speed 60] [--home-ms 1000] [--corrupt]
//
// Phím tắt khi đang chạy:  e = dừng tại máy (STOP qua USB) | o = rút Wi-Fi | c = cắm lại Wi-Fi | q = thoát
//
// Hành vi theo từng nhánh của firmware/esp32s3_mqtt/esp32s3_mqtt.ino (handleCtl, pollCtl, onChunk,
// rxDone, runJob, doPause, doCancel, doError, doHome, mqttTask): cùng chuỗi state/event/error.
// tools/mqtt-trace.js so chuỗi bản tin của sim với firmware thật trên cùng một job.
// Chỗ sim KHÁC firmware (cố ý, không thấy được qua chuỗi state/event):
//   - không chạy G-code: "vẽ" = đi qua từng dòng với tốc độ --speed dòng/giây;
//   - vị trí máy coi là (0,0) khi quét soft limit (firmware dùng vị trí thật);
//   - jobId dạng 12.0 được coi là 12 (JSON.parse không phân biệt; firmware coi là thiếu);
//   - không có cổng USB nên không có FILE_ERROR "BUSY (LOCAL)".
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.resolve(__dirname, "..");
const PROFILE = JSON.parse(fs.readFileSync(path.join(ROOT, "machine-profile.json"), "utf8"));
// Bộ quét trước FILE_OK: đúng hàm scanJob mà tools/check-job-logic.js so với jl_scanJob (C)
const { FW, FirmwareModel } = require(path.join(ROOT, "server", "src", "firmware-model.js"));
const SCAN_FW = { ...FW, arcTolerance: PROFILE.arcToleranceMm };

const SIM_VERSION = "sim-3.0";
const AREA = PROFILE.workArea;
const JOB_MAX_BYTES = PROFILE.jobMaxBytes; // bộ nhớ job PSRAM của firmware
const PROGRESS_STEP = 2;                   // PROGRESS_STEP của firmware
const RX_TIMEOUT_MS = 30000;               // RX_TIMEOUT_MS
const EVT_QUEUE_LEN = 32;                  // EVT_QUEUE_LEN: bản tin chờ gửi khi mất mạng
const HEARTBEAT_MS = 5000;
const LINE_MAX = 256;                      // JL_LINE_MAX
const TICK_MS = 20;
const LWT = { state: "OFFLINE", event: "LWT" };

const isU32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xFFFFFFFF;
/** jl_cmdJobId: số nguyên ≥ 1 vừa uint32, còn lại (null, "12", 0, âm, lẻ, thiếu) = không có → 0 */
const cmdJobId = (m) => (isU32(m.jobId) && m.jobId > 0 ? m.jobId : 0);
/** jl_jobIdProblem(has, id, cur, true) */
function jobIdProblem(id, cur) {
  if (!id) return "MISSING_JOB_ID";
  if (!cur || id !== cur) return "JOB_MISMATCH";
  return null;
}
/** jl_b64decode: độ dài chia hết cho 4, '=' chỉ ở 2 vị trí cuối của khối cuối */
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const isSpace = (b) => b === 0x20 || (b >= 0x09 && b <= 0x0d);

/** jl_nextLine: dòng job kế tiếp từ byte pos → { line, pos, endPos } hoặc null */
function nextLine(buf, pos) {
  while (pos < buf.length) {
    const s = pos;
    let p = buf.indexOf(0x0a, s);
    if (p < 0) p = buf.length;
    let e = Math.min(p, s + LINE_MAX - 1);
    pos = p < buf.length ? p + 1 : p;
    let a = s;
    while (a < e && isSpace(buf[a])) a++;
    while (e > a && isSpace(buf[e - 1])) e--;
    if (a === e || buf[a] === 0x3b || buf[a] === 0x28) continue; // ';' '('
    let line = buf.toString("latin1", a, e);
    const sc = line.indexOf(";");
    if (sc >= 0) line = line.slice(0, sc).trimEnd();
    if (!line) continue;
    return { line, pos, endPos: pos };
  }
  return null;
}

/**
 * Lõi state machine, không phụ thuộc MQTT.
 * transport: { connected(): bool, publish(obj) } — publish chỉ được gọi khi connected().
 */
function createSim({ transport, linesPerSec = 60, homeMs = 1000, corrupt = false, log = () => {} }) {
  const t0 = Date.now();
  const st = { state: "IDLE", jobId: 0, progress: -1, pauseReq: false };
  let rx = null;          // đang nhận file
  let job = null;         // { buf, total, pos, donePos, lastSent, timer }
  let resumePos = 0;
  let homing = null;
  const deferred = [];    // lệnh tới trong lúc về gốc (firmware xử lý sau khi G28 xong)
  const pending = [];     // bản tin chờ gửi khi mất mạng
  let connects = 0;
  let corruptNext = corrupt;

  function build(state, jobId, progress, event, error, caps) {
    const m = { state, jobId: jobId || null };
    if (progress >= 0) m.progress = Math.round(progress * 10) / 10;
    m.event = event || null;
    if (error) m.error = error;
    if (caps) m.caps = { homing: "soft", limits: false, estop: false, area: [AREA.width, AREA.height], fw: SIM_VERSION };
    m.up = Date.now() - t0;
    return m;
  }
  /** postEvent: bản tin chỉ có tiến độ (droppable) bỏ khi mất mạng; còn lại xếp hàng gửi bù */
  function post(msg, droppable) {
    log("→", JSON.stringify(msg));
    if (transport.connected()) return transport.publish(msg);
    if (droppable) return;
    if (pending.length >= EVT_QUEUE_LEN) { log("CANH BAO: hàng sự kiện đầy, bỏ 1 bản tin"); return; }
    pending.push(msg);
  }
  const emitRaw = (state, jobId, progress, event, error, caps = false, droppable = false) =>
    post(build(state, jobId, progress, event, error, caps), droppable);
  const emitNow = (event, error, droppable = false) => emitRaw(st.state, st.jobId, st.progress, event, error, false, droppable);
  function setState(state, jobId, progress) { st.state = state; st.jobId = jobId; st.progress = progress; }

  function stopTimers() {
    if (job?.timer) { clearInterval(job.timer); job.timer = null; }
  }
  function toIdle() {
    stopTimers();
    if (rx) { clearTimeout(rx.timer); rx = null; }
    setState("IDLE", 0, -1);
    st.pauseReq = false;
    job = null;
    emitNow();
  }
  function rejectCmd(m, name, id, reason) {
    emitNow("CMD_REJECTED", id ? `${name} jobId=${id}: ${reason}` : `${name}: ${reason}`);
  }
  /** failRxLocked: FILE_ERROR kèm jobId (state IDLE) rồi bản tin IDLE */
  function failRx(jobId, err) {
    if (rx) { clearTimeout(rx.timer); rx = null; }
    setState("IDLE", 0, -1);
    st.pauseReq = false;
    job = null;
    emitRaw("IDLE", jobId, -1, "FILE_ERROR", err);
    emitRaw("IDLE", 0, -1);
  }

  // ---------------- Nhận file ----------------
  function startJob(m, id) {
    if (!id) return rejectCmd(m, "START_JOB", 0, "MISSING_JOB_ID");
    const s = st.state;
    if (st.jobId === id && s !== "IDLE") return;            // bản gửi lại của job đang nhận/vẽ
    if (s !== "IDLE") return emitRaw(s, id, -1, "FILE_ERROR", `BUSY (${s})`);
    let bad = null;
    if (!isU32(m.size) || !isU32(m.chunks) || !isU32(m.crc32) || m.size === 0 || m.chunks === 0 || m.chunks > m.size) bad = "BAD_START_JOB";
    else if (m.size > JOB_MAX_BYTES) bad = "TOO_LARGE";
    if (bad) return emitRaw("IDLE", id, -1, "FILE_ERROR", bad);
    rx = { size: m.size, chunks: m.chunks, crc: m.crc32, next: 0, len: 0, parts: [] };
    rx.timer = setTimeout(() => {
      log(`hết ${RX_TIMEOUT_MS / 1000} s, mới nhận ${rx.next}/${rx.chunks} gói`);
      failRx(st.jobId, "TIMEOUT");
    }, RX_TIMEOUT_MS);
    setState("RECEIVING", id, 0);
    st.pauseReq = false;
    emitNow();
  }

  function onChunk(m) {
    if (!m || !isU32(m.jobId) || !isU32(m.seq) || !isU32(m.crc32) || typeof m.data !== "string") return;
    if (st.state !== "RECEIVING" || m.jobId !== st.jobId) return;   // gói cũ / của job khác
    if (m.seq < rx.next) return;                                    // gửi lại (QoS 1): bỏ
    if (m.seq > rx.next) return failRx(m.jobId, `MISSING_CHUNK ${rx.next}`);
    const data = B64.test(m.data) ? Buffer.from(m.data, "base64") : null;
    if (!data || data.length > Math.min(rx.size - rx.len, JOB_MAX_BYTES - rx.len)) return failRx(m.jobId, `BAD_CHUNK ${m.seq}`);
    let crc = zlib.crc32(data);
    if (corruptNext) { crc = (crc ^ 1) >>> 0; corruptNext = false; log("!! giả lập gói hỏng (sai CRC)"); }
    if (crc !== m.crc32) return failRx(m.jobId, `CRC_MISMATCH ${m.seq}`);
    rx.parts.push(data); rx.len += data.length; rx.next++;
    if (rx.next === rx.chunks) rxDone();
  }

  function rxDone() {
    const id = st.jobId;
    const file = Buffer.concat(rx.parts);
    let err = null;
    if (file.length !== rx.size) err = "SIZE_MISMATCH";
    else if (zlib.crc32(file) !== rx.crc) err = "FILE_CRC_MISMATCH";
    else {
      const r = FirmwareModel.scanJob(file.toString("latin1"), SCAN_FW, AREA, 0, 0);
      if (r.err) { err = r.code; log(`${r.code} ở dòng job ${r.lineNo}`); }
    }
    if (err) return failRx(id, err);
    clearTimeout(rx.timer); rx = null;
    job = { buf: file, total: file.length, pos: 0, donePos: 0, lastSent: -PROGRESS_STEP, timer: null };
    emitNow("FILE_OK");
    setState("READY", id, 0);
    emitNow("JOB_READY");
    if (st.pauseReq) {
      // Quyết định C3: PAUSE tới lúc đang nhận → nhận hết, FILE_OK, rồi PAUSED thay vì DRAWING
      st.pauseReq = false;
      resumePos = 0;
      setState("PAUSED", id, 0);
      return emitNow();
    }
    runJob(0);
  }

  // ---------------- Vẽ ----------------
  function runJob(startPos) {
    if (startPos === 0) job.donePos = 0;
    job.pos = startPos;
    job.lastSent = -PROGRESS_STEP;
    setState("DRAWING", st.jobId, job.total ? (job.donePos * 100) / job.total : 0);
    emitNow();
    const perTick = Math.max(1, Math.round((linesPerSec * TICK_MS) / 1000));
    job.timer = setInterval(() => {
      for (let i = 0; i < perTick; i++) {
        const l = nextLine(job.buf, job.pos);
        if (!l) return finishJob();
        job.pos = l.pos;
        job.donePos = l.endPos;
        let p = job.total ? (job.donePos * 100) / job.total : 0;
        p = Math.floor(Math.min(p, 100) * 10) / 10;
        st.progress = p;
        if (p >= job.lastSent + PROGRESS_STEP) { job.lastSent = p; emitNow(null, null, true); }
      }
    }, TICK_MS);
  }
  function finishJob() {
    stopTimers();
    st.progress = 100;
    emitNow("JOB_DONE");               // §5: sự kiện kết thúc kèm mã phiên TRƯỚC bản tin IDLE
    toIdle();
  }
  function doPause() {
    stopTimers();
    resumePos = job.donePos;
    st.state = "PAUSED";               // L9: không phát event "PEN_UP" (không có trong bảng event)
    emitNow();
  }
  function doCancel() {
    stopTimers();
    emitNow("CANCELLED");              // sau khi đã dừng và nâng bút
    toIdle();
  }
  /** Lỗi trong lúc vẽ: ERROR kèm jobId (để server đánh dấu phiên FAILED), RỒI mới xóa jobId */
  function doError(err) {
    stopTimers();
    emitRaw("ERROR", st.jobId, st.progress, "ERROR", err);
    setState("ERROR", 0, -1);
    job = null;
    emitNow();
    log("LỖI:", err, "— gửi HOME để về IDLE");
  }
  function doHome() {
    setState("HOMING", 0, -1);
    emitNow();
    homing = setTimeout(() => {
      homing = null;
      setState("IDLE", 0, -1);
      emitRaw("IDLE", 0, -1, "READY", null, true);   // L9: HOME xong phát READY kèm caps
      while (deferred.length && !homing) onCmd(deferred.shift());
    }, homeMs);
  }

  // ---------------- Lệnh ----------------
  /** pollCtl: lệnh tới trong lúc DRAWING */
  function drawingCmd(m, name, id) {
    switch (name) {
      case "PAUSE": case "CANCEL": case "RESUME": {
        const why = jobIdProblem(id, st.jobId);
        if (why) return rejectCmd(m, name, id, why);
        if (name === "PAUSE") return doPause();
        if (name === "CANCEL") return doCancel();
        return;                                          // RESUME khi đang vẽ: bỏ qua
      }
      case "START_JOB":
        if (!id) return rejectCmd(m, name, 0, "MISSING_JOB_ID");
        if (id !== st.jobId) emitRaw("DRAWING", id, -1, "FILE_ERROR", "BUSY (DRAWING)");
        return;
      default: return rejectCmd(m, name, id, "NOT_ALLOWED_IN_DRAWING");
    }
  }

  function onCmd(m) {
    if (!m || typeof m.cmd !== "string") return;
    if (homing) { deferred.push(m); return; }
    const name = m.cmd.slice(0, 19);
    const id = cmdJobId(m);
    log("cmd", name, id || "");
    if (st.state === "DRAWING") return drawingCmd(m, name, id);
    const why = jobIdProblem(id, st.jobId);
    const s = st.state;
    switch (name) {
      case "START_JOB": return startJob(m, id);
      case "HOME":
        if (s === "IDLE" || s === "ERROR") return doHome();
        return rejectCmd(m, name, id, "NOT_IDLE");
      case "PAUSE":
        if (why) return rejectCmd(m, name, id, why);
        if (s === "RECEIVING" || s === "READY") st.pauseReq = true;
        return;                                          // PAUSED rồi: bỏ qua
      case "RESUME":
        if (why) return rejectCmd(m, name, id, why);
        if (s === "RECEIVING" || s === "READY") st.pauseReq = false;
        else if (s === "PAUSED") runJob(resumePos);
        return;
      case "CANCEL":
        if (why) return rejectCmd(m, name, id, why);
        if (s === "RECEIVING" || s === "READY") { emitNow("CANCELLED"); toIdle(); }
        else if (s === "PAUSED") doCancel();
        return;
      default: return rejectCmd(m, name, id, "UNKNOWN_CMD");
    }
  }

  return {
    /** Khởi động: soft-home, không HOMING; READY kèm caps xếp hàng chờ kết nối (như setup()) */
    boot() { setState("IDLE", 0, -1); emitRaw("IDLE", 0, -1, "READY", null, true); },
    /** Sau mỗi lần kết nối + subscribe: gửi bù TRƯỚC bản tin đồng bộ; từ lần 2 kèm RECONNECTED */
    onConnect() {
      connects++;
      while (pending.length && transport.connected()) transport.publish(pending.shift());
      transport.publish(build(st.state, st.jobId, st.progress, connects > 1 ? "RECONNECTED" : null));
    },
    heartbeat() { if (transport.connected()) transport.publish(build(st.state, st.jobId, st.progress, "HEARTBEAT")); },
    onCmd,
    onChunk,
    /** Gõ STOP qua USB trong lúc vẽ (firmware: STOPPED_LOCALLY) */
    localStop() { if (st.state === "DRAWING") doError("STOPPED_LOCALLY"); },
    stop() { stopTimers(); clearTimeout(rx?.timer); clearTimeout(homing); },
    get state() { return { ...st }; },
  };
}

/** Nối lõi sim với broker MQTT. mqttLib: module "mqtt" (test truyền bản của server). */
function connectSim({ mqttLib, url, id, token, heartbeatMs = HEARTBEAT_MS, ...opts }) {
  const T = { cmd: `cnc/${id}/cmd`, file: `cnc/${id}/file`, status: `cnc/${id}/status` };
  let client = null;
  const sim = createSim({
    ...opts,
    transport: {
      connected: () => Boolean(client?.connected),
      publish: (msg) => client.publish(T.status, JSON.stringify(msg), { qos: 1 }),
    },
  });
  sim.boot();
  client = mqttLib.connect(url, {
    clientId: id, username: id, password: token, clean: true, reconnectPeriod: 2000,
    // Bị broker từ chối (máy bị tắt/đổi token) vẫn thử lại, để bật lại máy là sim tự vào.
    reconnectOnConnackError: true,
    will: { topic: T.status, payload: JSON.stringify(LWT), qos: 1, retain: false },
  });
  // cleanSession = true: subscribe lại sau MỖI lần kết nối, rồi mới gửi bù + bản tin đồng bộ
  client.on("connect", () => client.subscribe([T.cmd, T.file], { qos: 1 }, (err) => {
    if (err) { (opts.log || console.log)("subscribe lỗi:", err.message); return; }
    sim.onConnect();
  }));
  client.on("message", (topic, buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { return; }
    if (topic === T.cmd) sim.onCmd(msg);
    else if (topic === T.file) sim.onChunk(msg);
  });
  const hb = setInterval(() => sim.heartbeat(), heartbeatMs);
  return {
    sim, client, topics: T,
    end() { clearInterval(hb); sim.stop(); return new Promise((r) => client.end(true, {}, r)); },
  };
}

function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).reduce((acc, a, i, arr) => {
      if (a.startsWith("--")) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true]);
      return acc;
    }, []),
  );
  const id = args.id || "sim-01";
  const log = (...a) => console.log(`[${id}]`, ...a);
  const { client, sim } = connectSim({
    mqttLib: require("mqtt"),
    url: args.url || "mqtt://localhost:1883",
    id,
    token: args.token || `${id}-token`,
    linesPerSec: Number(args.speed || 60),
    homeMs: Number(args["home-ms"] || 1000),
    corrupt: Boolean(args.corrupt),
    log,
  });
  client.on("connect", () => log("MQTT connected"));
  client.on("error", (e) => log("MQTT error:", e.message));

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.on("data", (k) => {
      const key = k.toString();
      if (key === "q" || key === "\u0003") process.exit(0);
      if (key === "e") sim.localStop();
      if (key === "o") { log("Rút Wi-Fi (máy vẫn vẽ tiếp file cục bộ)"); client.options.reconnectPeriod = 0; client.stream.destroy(); }
      if (key === "c") { log("Cắm lại Wi-Fi"); client.options.reconnectPeriod = 2000; client.reconnect(); }
    });
  }
  log(`connecting ${args.url || "mqtt://localhost:1883"} — phím: e=STOP tại máy, o=offline, c=online, q=thoát`);
}

if (require.main === module) main();

module.exports = { createSim, connectSim, nextLine, SIM_VERSION };
