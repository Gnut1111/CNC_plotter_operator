#!/usr/bin/env node
// Ghi và so chuỗi bản tin cnc/<id>/status của một máy (firmware thật hoặc simulator/sim.js)
// trên CÙNG một job và CÙNG một kịch bản lệnh. Xem firmware/esp32s3_mqtt/README.md.
//
// Công cụ tự dựng broker MQTT (aedes của server) và đóng vai server: gửi START_JOB + các gói
// file như dispatcher, rồi gửi lệnh theo kịch bản. Vì vậy phải TẮT server Pixel2Plot (hoặc dùng
// --port khác và trỏ máy vào cổng đó). Không cần CSDL hay tài khoản.
//
//   node tools/mqtt-trace.js run --id cnc-01 --gcode job.gcode --out fw.jsonl [--token T] [--port 1883]
//        [--host 0.0.0.0] [--job 1001] [--step "<khi>=<lệnh>"]... [--drop-chunk N] [--timeout 600]
//   node tools/mqtt-trace.js compare fw.jsonl sim.jsonl
//   node tools/mqtt-trace.js show fw.jsonl
//
// --step (chạy lần lượt; bước sau chỉ được xét khi bước trước đã chạy):
//   <khi>   start           ngay sau START_JOB, trước gói đầu tiên
//           chunk:N         sau khi gửi gói N
//           progress:P      bản tin DRAWING có progress ≥ P
//           state:S         bản tin có state S          event:E   bản tin có event E
//           thêm "+ms" để chờ thêm, vd state:PAUSED+1500
//   <lệnh>  PAUSE | RESUME | CANCEL | START_JOB (kèm jobId của job) | HOME
//           PAUSE#99 = jobId 99 · PAUSE#- = không có jobId · RAW:{...} = JSON nguyên văn
// Không có --gcode: không gửi job, chỉ chạy kịch bản (vd --step "state:IDLE=HOME").
//
// So sánh (compare): bỏ "ts", "up", HEARTBEAT, và bản tin không có event mà state + jobId giống bản
// tin trước (bản tin tiến độ, bản tin đồng bộ; CMD_REJECTED và FILE_ERROR "BUSY" lúc máy bận không
// tính là "bản tin trước"). Chỉ so phần từ lúc công cụ bắt đầu gửi lệnh.
// caps so homing/limits/estop/area, không so fw.
const fs = require("fs");
const path = require("path");
const net = require("net");
const zlib = require("zlib");
const { pathToFileURL } = require("url");

const ROOT = path.resolve(__dirname, "..");
const SERVER_DIR = path.join(ROOT, "server");
const fromServer = (name) => require.resolve(name, { paths: [SERVER_DIR] });
const CHUNK_SIZE = require(path.join(SERVER_DIR, "src", "config.js")).transfer.chunkSize;
const TRACER_ID = "mqtt-trace";
const TERMINAL = new Set(["JOB_DONE", "CANCELLED", "FILE_ERROR", "ERROR"]);

// ---------------- Kịch bản ----------------
function parseStep(spec) {
  const eq = spec.indexOf("=");
  if (eq < 0) throw new Error(`--step "${spec}": thiếu "=" (dạng <khi>=<lệnh>)`);
  let when = spec.slice(0, eq).trim();
  const action = spec.slice(eq + 1).trim();
  let delay = 0;
  const plus = when.match(/^(.*)\+(\d+)$/);
  if (plus) { when = plus[1]; delay = Number(plus[2]); }
  const [kind, arg = ""] = when.split(":");
  if (!["start", "chunk", "progress", "state", "event"].includes(kind)) throw new Error(`--step "${spec}": không hiểu "${kind}"`);
  if ((kind === "chunk" || kind === "progress") && !Number.isFinite(Number(arg))) throw new Error(`--step "${spec}": cần số`);
  return { spec, kind, arg, delay, action };
}

function buildCmd(action, jobId) {
  if (typeof action === "function") return action;
  if (action.startsWith("RAW:")) return JSON.parse(action.slice(4));
  const [cmd, idSpec] = action.split("#");
  const msg = { cmd };
  if (cmd === "HOME" && idSpec === undefined) return msg;
  if (idSpec === "-") return msg;
  msg.jobId = idSpec === undefined ? jobId : Number(idSpec);
  return msg;
}

function stepMatches(step, ev) {
  switch (step.kind) {
    case "start": return ev.type === "start";
    case "chunk": return ev.type === "chunk" && ev.seq === Number(step.arg);
    case "progress": return ev.type === "status" && ev.msg.state === "DRAWING" && ev.msg.progress >= Number(step.arg);
    case "state": return ev.type === "status" && ev.msg.state === step.arg;
    case "event": return ev.type === "status" && ev.msg.event === step.arg;
    default: return false;
  }
}

// ---------------- Broker ----------------
async function startBroker({ port, host = "127.0.0.1", id, token }) {
  const { Aedes } = await import(pathToFileURL(fromServer("aedes")).href);
  const broker = await Aedes.createBroker();
  broker.authenticate = (client, username, password, done) => {
    const ok = client.id === TRACER_ID
      || (client.id === id && username === id && (token == null || String(password || "") === token));
    if (ok) return done(null, true);
    const err = new Error("Auth error"); err.returnCode = 4;
    done(err, false);
  };
  const server = net.createServer(broker.handle);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  return {
    port: server.address().port,
    async close() {
      for (const c of Object.values(broker.clients)) c.close();
      await new Promise((r) => server.close(r));
      await new Promise((r) => broker.close(r));
    },
  };
}

// ---------------- Ghi ----------------
/**
 * Chạy một job + kịch bản, trả bản ghi { header, records }.
 * Nếu không truyền broker thì tự dựng (port, host, token).
 */
async function runTrace({ id, gcode = null, steps = [], jobId = 1001, port = 1883, host = "127.0.0.1", token = null,
  broker = null, dropChunk = null, timeoutMs = 600000, waitIdleMs = 30000, settleMs = 500, log = () => {} }) {
  const ownBroker = !broker;
  if (ownBroker) broker = await startBroker({ port, host, id, token });
  const mqtt = require(fromServer("mqtt"));
  const T = { cmd: `cnc/${id}/cmd`, file: `cnc/${id}/file`, status: `cnc/${id}/status` };
  const client = mqtt.connect(`mqtt://127.0.0.1:${broker.port}`, { clientId: TRACER_ID, username: TRACER_ID, reconnectPeriod: 0 });
  const t0 = Date.now();
  const records = [];
  const parsed = steps.map((s) => (typeof s === "string" ? parseStep(s) : s));
  const header = {
    type: "header", trace: 1, id, jobId: gcode ? jobId : null, steps: parsed.map((s) => s.spec),
    gcode: gcode ? { name: gcode.name, size: gcode.data.length, crc32: zlib.crc32(gcode.data) } : null,
    chunkSize: CHUNK_SIZE, dropChunk, started: new Date(t0).toISOString(),
  };

  let next = 0;                 // bước kịch bản kế tiếp
  let jobEnded = !gcode;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  let idleWaiter = null;
  let settleTimer = null;
  // Sự kiện xử lý tuần tự; bước kế tiếp chỉ xét sự kiện tới SAU khi bước trước đã gửi lệnh.
  let chain = Promise.resolve();
  let seqNo = 0, armedAt = 0;

  const mark = (what) => { records.push({ type: "mark", t: Date.now() - t0, what }); log(">", what); };

  async function sendCmd(action) {
    const cmd = buildCmd(action, jobId);
    if (typeof cmd === "function") { mark(`fn ${cmd.name || "?"}`); return cmd(); }
    mark(`cmd ${JSON.stringify(cmd)}`);
    await client.publishAsync(T.cmd, JSON.stringify(cmd), { qos: 1 });
  }

  async function handle(ev) {
    if (ev.n >= armedAt && next < parsed.length && stepMatches(parsed[next], ev)) {
      const step = parsed[next];
      if (step.delay) await new Promise((r) => setTimeout(r, step.delay));
      await sendCmd(step.action);
      next++;
      armedAt = seqNo;
    }
    const msg = ev.msg;
    if (msg && ev.n >= armedAt && next >= parsed.length && jobEnded && !settleTimer
        && (msg.state === "IDLE" || msg.state === "ERROR") && msg.jobId == null) {
      settleTimer = setTimeout(() => resolveDone(), settleMs);
    }
  }
  /** Đưa sự kiện vào hàng; trả promise xong khi sự kiện đã được xét */
  function onEvent(ev) {
    ev.n = seqNo++;
    chain = chain.then(() => handle(ev)).catch(rejectDone);
    return chain;
  }

  client.on("message", (topic, buf) => {
    if (topic !== T.status) return;
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { msg = { raw: buf.toString() }; }
    records.push({ type: "status", t: Date.now() - t0, msg });
    log(" ", JSON.stringify(msg));
    if (idleWaiter && msg.state === "IDLE") idleWaiter();
    if (gcode && msg.jobId === jobId && TERMINAL.has(msg.event)) jobEnded = true;
    onEvent({ type: "status", msg });
  });

  const timer = setTimeout(() => rejectDone(new Error(`quá ${timeoutMs / 1000} s chưa xong kịch bản (bước ${next}/${parsed.length})`)), timeoutMs);
  try {
    await new Promise((res, rej) => { client.once("connect", res); client.once("error", rej); });
    await client.subscribeAsync(T.status, { qos: 1 });
    log(`broker :${broker.port} — chờ ${id} báo IDLE (nhịp tim 5 s)...`);
    let idleTimer;
    await new Promise((res, rej) => {
      idleWaiter = res;
      idleTimer = setTimeout(() => rej(new Error(`${id} không báo IDLE trong ${waitIdleMs / 1000} s`)), waitIdleMs);
    }).finally(() => clearTimeout(idleTimer));
    idleWaiter = null;

    if (gcode) {
      const data = gcode.data;
      const total = Math.ceil(data.length / CHUNK_SIZE);
      armedAt = seqNo;   // bản tin trước job (khởi động, nhịp tim) không kích hoạt kịch bản
      mark(`START_JOB ${jobId} ${data.length} B ${total} gói`);
      await client.publishAsync(T.cmd, JSON.stringify({ cmd: "START_JOB", jobId, size: data.length, chunks: total, crc32: zlib.crc32(data) }), { qos: 1 });
      await onEvent({ type: "start" });
      for (let seq = 0; seq < total; seq++) {
        if (seq === dropChunk) { mark(`bỏ gói ${seq}`); continue; }
        const chunk = data.subarray(seq * CHUNK_SIZE, (seq + 1) * CHUNK_SIZE);
        await client.publishAsync(T.file, JSON.stringify({ jobId, seq, total, crc32: zlib.crc32(chunk), data: chunk.toString("base64") }), { qos: 1 });
        await onEvent({ type: "chunk", seq });
      }
      mark("đã gửi hết gói");
    } else {
      mark("bắt đầu kịch bản");
      // Không có job: bước đầu có thể đợi state:IDLE — xét lại bản tin IDLE vừa thấy
      armedAt = seqNo;
      const lastIdle = [...records].reverse().find((r) => r.type === "status" && r.msg.state === "IDLE");
      if (lastIdle) await onEvent({ type: "status", msg: lastIdle.msg });
    }
    await done;
  } catch (e) {
    e.trace = { header: { ...header, incomplete: e.message }, records };   // bản ghi dở: vẫn ghi được ra file
    throw e;
  } finally {
    clearTimeout(timer);
    clearTimeout(settleTimer);
    await new Promise((r) => client.end(true, {}, r));
    if (ownBroker) await broker.close();
  }
  return { header, records };
}

function writeTrace(file, trace) {
  fs.writeFileSync(file, [trace.header, ...trace.records].map((r) => JSON.stringify(r)).join("\n") + "\n");
}
function readTrace(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { header: lines[0], records: lines.slice(1) };
}

// ---------------- So ----------------
/** Chuỗi so được: mỗi phần tử "STATE job EVENT [error] [+caps{...}]" */
function normalize(trace) {
  const J = trace.header.jobId;
  const out = [];
  let started = false, prev = null;
  for (const r of trace.records) {
    if (r.type === "mark") { started = true; continue; }
    if (!started) continue;
    const m = r.msg;
    if (m.event === "HEARTBEAT") continue;
    const job = m.jobId == null ? "-" : m.jobId === J ? "J" : String(m.jobId);
    if (m.event == null && prev && prev.state === m.state && prev.job === job) continue;
    // Bản tin "bên lề" không đổi trạng thái máy: CMD_REJECTED, FILE_ERROR "BUSY" của job khác lúc đang bận
    const side = m.event === "CMD_REJECTED" || (m.event === "FILE_ERROR" && m.state !== "IDLE");
    if (!side) prev = { state: m.state, job };
    let s = `${m.state} ${job} ${m.event || "-"}`;
    if (m.error != null) s += ` "${m.error}"`;
    if (m.caps) s += ` +caps{${m.caps.homing},${m.caps.limits},${m.caps.estop},${(m.caps.area || []).join("x")}}`;
    out.push(s);
  }
  return out;
}

/** Kiểm riêng một bản ghi: tiến độ không giảm trong một lượt vẽ, ≤ 100, JOB_DONE = 100 */
function checkProgress(trace) {
  const notes = [];
  let last = null;
  for (const r of trace.records) {
    if (r.type !== "status") continue;
    const m = r.msg;
    if (m.jobId !== trace.header.jobId) { if (m.jobId == null) last = null; continue; }   // bỏ "BUSY" của job khác
    if (m.state !== "DRAWING" && m.state !== "PAUSED") { last = null; continue; }
    if (typeof m.progress !== "number") { notes.push(`t=${r.t}: ${m.state} thiếu progress`); continue; }
    if (m.progress > 100) notes.push(`t=${r.t}: progress ${m.progress} > 100`);
    if (last != null && m.progress < last) notes.push(`t=${r.t}: progress giảm ${last} → ${m.progress}`);
    if (m.event === "JOB_DONE" && m.progress !== 100) notes.push(`t=${r.t}: JOB_DONE progress ${m.progress}`);
    last = m.progress;
  }
  return notes;
}

function compare(a, b) {
  const A = normalize(a), B = normalize(b);
  const n = Math.max(A.length, B.length);
  let first = -1;
  for (let i = 0; i < n; i++) if (A[i] !== B[i]) { first = i; break; }
  const sameJob = JSON.stringify(a.header.gcode) === JSON.stringify(b.header.gcode)
    && JSON.stringify(a.header.steps) === JSON.stringify(b.header.steps) && a.header.dropChunk === b.header.dropChunk;
  return { equal: first < 0, first, A, B, sameJob };
}

function formatCompare(r, nameA, nameB) {
  const w = Math.max(nameA.length, ...r.A.map((s) => s.length)) + 2;
  const lines = [`   ${nameA.padEnd(w)}${nameB}`];
  const n = Math.max(r.A.length, r.B.length);
  for (let i = 0; i < n; i++) {
    const mark = r.A[i] === r.B[i] ? " " : "≠";
    lines.push(`${mark}  ${(r.A[i] ?? "(hết)").padEnd(w)}${r.B[i] ?? "(hết)"}`);
  }
  return lines.join("\n");
}

// ---------------- CLI ----------------
function parseArgs(argv) {
  const out = { _: [], step: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const k = a.slice(2), v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) { out[k] = true; continue; }
    if (k === "step") out.step.push(v); else out[k] = v;
    i++;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [mode, f1, f2] = args._;
  if (mode === "run") {
    if (!args.id) throw new Error("cần --id <mã máy>");
    const gcode = args.gcode ? { name: path.basename(args.gcode), data: fs.readFileSync(args.gcode) } : null;
    const out = args.out || `trace-${args.id}-${Date.now()}.jsonl`;
    if (!args.token) console.log("(không có --token: broker nhận mọi mật khẩu cho mã máy này)");
    if (!gcode && args.step.some((s) => /^(start|chunk|progress)/.test(s))) throw new Error("bước start/chunk/progress cần --gcode");
    let trace;
    try {
      trace = await runTrace({
      id: args.id, gcode, steps: args.step, token: args.token || null,
      port: Number(args.port || 1883), host: args.host || "0.0.0.0", jobId: Number(args.job || 1001),
      dropChunk: args["drop-chunk"] != null ? Number(args["drop-chunk"]) : null,
      timeoutMs: Number(args.timeout || 600) * 1000, waitIdleMs: Number(args["wait-idle"] || 60) * 1000,
      log: (...a) => console.log(...a),
      });
    } catch (e) {
      if (e.trace) { writeTrace(out, e.trace); console.log(`\nBản ghi DỞ (${e.trace.records.length} bản ghi) đã lưu vào ${out}`); }
      throw e;
    }
    writeTrace(out, trace);
    console.log(`\nĐã ghi ${trace.records.length} bản ghi vào ${out}\n`);
    console.log(normalize(trace).join("\n"));
    for (const n of checkProgress(trace)) console.log("CẢNH BÁO:", n);
  } else if (mode === "compare" && f1 && f2) {
    const r = compare(readTrace(f1), readTrace(f2));
    console.log(formatCompare(r, path.basename(f1), path.basename(f2)));
    if (!r.sameJob) console.log("\nCẢNH BÁO: hai bản ghi KHÔNG cùng job/kịch bản (gcode, --step, --drop-chunk khác nhau)");
    for (const [f, t] of [[f1, readTrace(f1)], [f2, readTrace(f2)]]) for (const n of checkProgress(t)) console.log(`CẢNH BÁO ${path.basename(f)}: ${n}`);
    console.log(r.equal ? "\nGIỐNG NHAU" : `\nKHÁC từ dòng ${r.first + 1}`);
    process.exitCode = r.equal ? 0 : 1;
  } else if (mode === "show" && f1) {
    const t = readTrace(f1);
    console.log(JSON.stringify(t.header));
    console.log(normalize(t).join("\n"));
    for (const n of checkProgress(t)) console.log("CẢNH BÁO:", n);
  } else {
    console.log(fs.readFileSync(__filename, "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
    process.exitCode = 2;
  }
}

if (require.main === module) main().catch((e) => { console.error("LỖI:", e.message); process.exitCode = 2; });

module.exports = { startBroker, runTrace, normalize, compare, checkProgress, formatCompare, writeTrace, readTrace, parseStep };
