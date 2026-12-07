// simulator/sim.js là bản tham chiếu của docs/mqtt-protocol.md: mỗi kịch bản dưới đây chạy sim qua
// tools/mqtt-trace.js (broker thật, gửi job như dispatcher) và so chuỗi state/event/error với chuỗi
// RÚT RA TỪ firmware/esp32s3_mqtt/esp32s3_mqtt.ino (tên hàm firmware ghi cạnh từng chuỗi).
// Cùng các kịch bản này chạy được với máy thật: node tools/mqtt-trace.js run ... rồi compare.
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { crc32 } = require("node:zlib");
const mqtt = require("mqtt");

const ROOT = path.resolve(__dirname, "../..");
const { connectSim, createSim } = require(path.join(ROOT, "simulator", "sim.js"));
const trace = require(path.join(ROOT, "tools", "mqtt-trace.js"));
const { profile } = require("../src/machine-profile");

const ID = "sim-test";
const CAPS = `+caps{soft,false,false,${profile.workArea.width}x${profile.workArea.height}}`;

function gcodeJob(lines = 600, extra = "") {
  const out = ["G21", "G90", "G0 Z5", "G0 X10 Y10", "G1 Z0 F300"];
  for (let i = 0; i < lines; i++) out.push(`G1 X${(10 + (i % 100)).toFixed(2)} Y${(10 + Math.floor(i / 100) * 5).toFixed(2)} F1800`);
  if (extra) out.push(extra);
  out.push("G0 Z5", "G0 X0 Y0", "M2");
  return { name: "test.gcode", data: Buffer.from(out.join("\n") + "\n") };
}

// runJob/rxDone: RECEIVING → FILE_OK (state RECEIVING) → READY/JOB_READY → DRAWING
const RX_OK = ["RECEIVING J -", "RECEIVING J FILE_OK", "READY J JOB_READY", "DRAWING J -"];
const DONE = ["DRAWING J JOB_DONE", "IDLE - -"];   // runJob: JOB_DONE kèm jobId TRƯỚC IDLE (toIdle)

test("sim.js phát đúng chuỗi bản tin của firmware MQTT", { timeout: 60_000 }, async (t) => {
  const broker = await trace.startBroker({ port: 0, id: ID, token: "tok" });
  const machine = connectSim({ mqttLib: mqtt, url: `mqtt://127.0.0.1:${broker.port}`, id: ID, token: "tok",
    linesPerSec: 1500, homeMs: 50, heartbeatMs: 150 });
  t.after(async () => { await machine.end(); await broker.close(); });

  let jobId = 500;
  async function run(name, { gcode = gcodeJob(), steps = [], dropChunk = null }, expected) {
    const tr = await trace.runTrace({ broker, id: ID, gcode, steps, dropChunk, jobId: ++jobId, timeoutMs: 15_000, settleMs: 300 });
    const got = trace.normalize(tr);
    assert.deepEqual(got, expected, `${name}\n${got.join("\n")}`);
    assert.deepEqual(trace.checkProgress(tr), [], name);
    return tr;
  }

  const normal = await run("job bình thường", {}, [...RX_OK, ...DONE]);
  // doPause: PAUSED kèm progress, KHÔNG có event (L9: sim cũ phát "PEN_UP"); RESUME → runJob(resumePos)
  await run("PAUSE rồi RESUME", { steps: ["progress:30=PAUSE", "state:PAUSED+100=RESUME"] },
    [...RX_OK, "PAUSED J -", "DRAWING J -", ...DONE]);
  // C3 (handleCtl PAUSE khi RECEIVING → smPauseReq; rxDone → PAUSED thay vì runJob)
  await run("PAUSE lúc đang nhận file (C3)", { steps: ["start=PAUSE", "state:PAUSED=RESUME"] },
    ["RECEIVING J -", "RECEIVING J FILE_OK", "READY J JOB_READY", "PAUSED J -", "DRAWING J -", ...DONE]);
  await run("PAUSE lúc nhận, CANCEL khi PAUSED", { steps: ["start=PAUSE", "state:PAUSED=CANCEL"] },
    ["RECEIVING J -", "RECEIVING J FILE_OK", "READY J JOB_READY", "PAUSED J -", "PAUSED J CANCELLED", "IDLE - -"]);
  // doCancel: CANCELLED (state DRAWING, jobId) rồi IDLE
  await run("CANCEL khi đang vẽ", { steps: ["progress:20=CANCEL"] }, [...RX_OK, "DRAWING J CANCELLED", "IDLE - -"]);
  // pollCtl: sai jobId, thiếu jobId, HOME khi vẽ, START_JOB job khác
  await run("lệnh bị từ chối khi đang vẽ", { steps: ["progress:10=PAUSE#99", "progress:10=PAUSE#-", "progress:10=HOME", "progress:10=START_JOB#77"] },
    [...RX_OK,
      'DRAWING J CMD_REJECTED "PAUSE jobId=99: JOB_MISMATCH"',
      'DRAWING J CMD_REJECTED "PAUSE: MISSING_JOB_ID"',
      'DRAWING J CMD_REJECTED "HOME: NOT_ALLOWED_IN_DRAWING"',
      'DRAWING 77 FILE_ERROR "BUSY (DRAWING)"',
      ...DONE]);
  // onChunk: gói lớn hơn gói đang chờ → MISSING_CHUNK; failRxLocked: FILE_ERROR (IDLE, jobId) rồi IDLE
  await run("thiếu gói", { dropChunk: 1 }, ["RECEIVING J -", 'IDLE J FILE_ERROR "MISSING_CHUNK 1"', "IDLE - -"]);
  // rxDone → jl_scanJob trước FILE_OK
  for (const [extra, code] of [["G91", "G91_NOT_ALLOWED"], [`G1 X${profile.workArea.width + 1} Y10`, "OUT_OF_BOUNDS"], ["G1 Xnan Y10", "BAD_NUMBER"]]) {
    await run(code, { gcode: gcodeJob(50, extra) }, ["RECEIVING J -", `IDLE J FILE_ERROR "${code}"`, "IDLE - -"]);
  }
  // doError: ERROR kèm jobId TRƯỚC khi xóa jobId (L9); doHome: HOMING → IDLE + READY kèm caps (L9)
  const stop = trace.parseStep("progress:20=x");
  stop.action = function localStop() { machine.sim.localStop(); };
  await run("STOP tại máy rồi HOME", { steps: [stop, "state:ERROR=HOME"] },
    [...RX_OK, 'ERROR J ERROR "STOPPED_LOCALLY"', "ERROR - -", "HOMING - -", `IDLE - READY ${CAPS}`]);
  await run("HOME khi rảnh", { gcode: null, steps: ["state:IDLE=HOME"] }, ["HOMING - -", `IDLE - READY ${CAPS}`]);

  // compare: cùng bản ghi → giống; sửa một bản tin → chỉ ra đúng dòng
  assert.equal(trace.compare(normal, normal).equal, true);
  const bad = structuredClone(normal);
  bad.records.find((r) => r.msg?.event === "JOB_READY").msg.event = "PEN_UP";
  const r = trace.compare(normal, bad);
  assert.equal(r.equal, false);
  assert.equal(r.first, 2);
});

test("Máy giả lập báo JOB_DONE đúng phiên khi kết nối lại sau khi vẽ xong", { timeout: 5000 }, async (t) => {
  let online = true;
  const sent = [];
  const sim = createSim({ transport: { connected: () => online, publish: (m) => sent.push(m) }, linesPerSec: 1000 });
  t.after(() => sim.stop());
  sim.boot();
  sim.onConnect();
  const jobId = 30;
  const { data } = gcodeJob(20);
  sim.onCmd({ cmd: "START_JOB", jobId, size: data.length, chunks: 1, crc32: crc32(data) });
  sim.onChunk({ jobId, seq: 0, total: 1, data: data.toString("base64"), crc32: crc32(data) });
  assert.equal(sim.state.state, "DRAWING");
  sent.length = 0;
  online = false;
  for (let i = 0; i < 50 && sim.state.state === "DRAWING"; i++) await delay(20);
  assert.equal(sim.state.state, "IDLE");
  assert.deepEqual(sent, []);
  online = true;
  sim.onConnect();
  assert.deepEqual(sent.map(({ state, event, jobId: id }) => [state, event, id]), [
    ["DRAWING", "JOB_DONE", jobId],
    ["IDLE", null, null],
    ["IDLE", "RECONNECTED", null],
  ]);
  assert.equal(sent[0].progress, 100);
});

test("sim.js: khởi động, gửi bù khi mất mạng, từ chối lệnh khi rảnh", () => {
  let online = false;
  const sent = [];
  const sim = createSim({ transport: { connected: () => online, publish: (m) => sent.push(m) }, homeMs: 10 });
  const brief = () => sent.splice(0).map((m) => `${m.state} ${m.jobId ?? "-"} ${m.event ?? "-"}${m.error ? ` "${m.error}"` : ""}`);
  sim.boot();                                     // setup(): READY kèm caps nằm hàng chờ tới khi có mạng
  assert.deepEqual(sent, []);
  online = true;
  sim.onConnect();                                // mqttTask: gửi bù TRƯỚC bản tin đồng bộ (lần đầu không event)
  const first = sent.slice();
  assert.deepEqual(brief(), ["IDLE - READY", "IDLE - -"]);
  assert.deepEqual(first[0].caps, { homing: "soft", limits: false, estop: false, area: [profile.workArea.width, profile.workArea.height], fw: "sim-3.0" });
  for (const m of first) {
    assert.equal("ts" in m, false, "C1: không gửi ts");
    assert.equal(typeof m.up, "number");
    assert.equal("progress" in m, false, "IDLE không có progress");
  }
  online = false;
  sim.onCmd({ cmd: "PAUSE", jobId: 5 });          // xếp hàng khi mất mạng
  online = true;
  sim.onConnect();
  assert.deepEqual(brief(), ['IDLE - CMD_REJECTED "PAUSE jobId=5: JOB_MISMATCH"', "IDLE - RECONNECTED"]);

  sim.onCmd({ cmd: "START_JOB", size: 10, chunks: 1, crc32: 1 });
  sim.onCmd({ cmd: "START_JOB", jobId: "12", size: 10, chunks: 1, crc32: 1 });
  sim.onCmd({ cmd: "START_JOB", jobId: 0, size: 10, chunks: 1, crc32: 1 });
  sim.onCmd({ cmd: "START_JOB", jobId: 12, size: 10, chunks: 11, crc32: 1 });
  sim.onCmd({ cmd: "START_JOB", jobId: 12, size: profile.jobMaxBytes + 1, chunks: 1000, crc32: 1 });
  sim.onCmd({ cmd: "CANCEL" });
  sim.onCmd({ cmd: "RESUME", jobId: 3 });
  sim.onCmd({ cmd: "JOG", jobId: 3 });
  sim.onCmd({ nope: 1 });                         // không có "cmd": bỏ qua, không trả lời
  assert.deepEqual(brief(), [
    'IDLE - CMD_REJECTED "START_JOB: MISSING_JOB_ID"',
    'IDLE - CMD_REJECTED "START_JOB: MISSING_JOB_ID"',
    'IDLE - CMD_REJECTED "START_JOB: MISSING_JOB_ID"',
    'IDLE 12 FILE_ERROR "BAD_START_JOB"',
    'IDLE 12 FILE_ERROR "TOO_LARGE"',
    'IDLE - CMD_REJECTED "CANCEL: MISSING_JOB_ID"',
    'IDLE - CMD_REJECTED "RESUME jobId=3: JOB_MISMATCH"',
    'IDLE - CMD_REJECTED "JOG jobId=3: UNKNOWN_CMD"',
  ]);

  sim.onCmd({ cmd: "START_JOB", jobId: 12, size: 4, chunks: 1, crc32: 1 });
  sim.onCmd({ cmd: "START_JOB", jobId: 12, size: 4, chunks: 1, crc32: 1 });   // gửi lại: bỏ qua
  sim.onCmd({ cmd: "START_JOB", jobId: 13, size: 4, chunks: 1, crc32: 1 });
  sim.onCmd({ cmd: "HOME" });
  sim.onChunk({ jobId: 12, seq: 0, total: 1, crc32: 0, data: "AB=C" });       // base64 sai luật firmware
  assert.deepEqual(brief(), [
    "RECEIVING 12 -",
    'RECEIVING 13 FILE_ERROR "BUSY (RECEIVING)"',
    'RECEIVING 12 CMD_REJECTED "HOME: NOT_IDLE"',
    'IDLE 12 FILE_ERROR "BAD_CHUNK 0"',
    "IDLE - -",
  ]);
  sim.stop();
});
