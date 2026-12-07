/* Unit test cho normalizeJobLine (js/firmware-model.js) — quy tắc core 0 của
   firmware MQTT. Firmware C++ phải cho đúng các cặp vào/ra dưới đây.
   node test/run-normalize-tests.js */
const assert = require("assert");
const FM = require("../js/firmware-model.js");
const C = require("../js/core.js");
const m = FM.create(C.FW);
const N = m.normalizeJobLine;

const cases = [
  // 1. Dòng chỉ gồm G0/G1 + Z (+F): góc = zValueToAngle(Z) như firmware (Z_MAP_MODE 0: Z>0 nâng, Z≤0 hạ)
  ["G1 Z0 F300", "PENDOWN"],
  ["G1 Z0", "PENDOWN"],
  ["g1 z0 f300", "PENDOWN"],
  ["G0 Z5", "PENUP"],                     // dòng nâng bút của server
  ["G0 Z1", "PENUP"],                     // dòng nâng bút của web tĩnh (core.js PEN_UP)
  ["G0 Z5 F600", "PENUP"],
  ["G1 Z5", "PENUP"],
  ["G0 Z5.0", "PENUP"],
  ["G1 Z2 F300", "PENUP"],                // firmware cũng hiểu Z2 là nâng
  ["G0 Z0.001", "PENUP"],
  ["G01 Z0.000 F60", "PENDOWN"],
  ["G01 Z-0.5 F120", "PENDOWN"],
  // 2. Dòng Z có thêm từ khác: KHÔNG đổi thành lệnh bút (sẽ mất từ đó), chỉ bỏ F, kèm cảnh báo
  ["G21 G90 G1 Z0 F300", "G21 G90 G1 Z0"],
  ["G1 Z0 AX5 F300", "G1 Z0 AX5"],        // "AX5" không phải từ X, nhưng là từ lạ
  // Có X, Y, I hoặc J → KHÔNG đụng F, không đổi thành lệnh bút
  ["G1 X10 Z0 F300", "G1 X10 Z0 F300"],
  ["G1 Y10 Z0 F300", "G1 Y10 Z0 F300"],
  ["G1 Z0 I1 F300", "G1 Z0 I1 F300"],
  ["G1 Z0 J1 F300", "G1 Z0 J1 F300"],
  ["G1 X10 Y20 F1800", "G1 X10 Y20 F1800"],
  // 3. G0 không có F → thêm F rapid mặc định; có F rồi thì giữ
  ["G0 X10 Y20", "G0 X10 Y20 F3000"],
  ["G00 X10 Y20", "G00 X10 Y20 F3000"],
  ["G0 X10 Y20 F4800", "G0 X10 Y20 F4800"],
  // Lệnh khác: giữ nguyên
  ["M2", "M2"],
  ["G28", "G28"],
  ["G92 X0 Y0", "G92 X0 Y0"],
  ["G21", "G21"],
  ["Z30", "Z30"],                         // lệnh góc servo trực tiếp, không phải G0/G1
  ["G2 X10 Y0 I5 J0 F600", "G2 X10 Y0 I5 J0 F600"],
];
for (const [inp, want] of cases) assert.strictEqual(N(inp), want, `normalizeJobLine("${inp}")`);

// Trạng thái theo job: F mặc định chỉ được thêm CHỪNG NÀO job chưa tự đặt F (feedRate/rapidRate
// của firmware giữ qua các job; mỗi job phải chạy như trên máy vừa khởi động)
const runJob = (lines) => { const st = m.newJobState(); return lines.map((l) => N(l, null, st)); };
assert.deepStrictEqual(runJob(["G0 X1 Y1", "G0 F4800", "G0 X2 Y2"]), ["G0 X1 Y1 F3000", "G0 F4800", "G0 X2 Y2"]);
assert.deepStrictEqual(runJob(["G1 X1 Y1", "G1 F1800", "G1 X2 Y2"]), ["G1 X1 Y1 F1500", "G1 F1800", "G1 X2 Y2"]);
assert.deepStrictEqual(runJob(["G2 X10 Y0 I5 J0", "G1 X1 Y1 F600", "G3 X0 Y0 I5 J0"]),
  ["G2 X10 Y0 I5 J0 F1500", "G1 X1 Y1 F600", "G3 X0 Y0 I5 J0"]);
// F bị bỏ ở dòng bút không tính là job đã đặt F
assert.deepStrictEqual(runJob(["G1 Z0 F300", "G1 X1 Y1"]), ["PENDOWN", "G1 X1 Y1 F1500"]);
// F của G0 không đặt feed và ngược lại
assert.deepStrictEqual(runJob(["G0 F4800", "G1 X1 Y1", "G1 F900", "G0 X0 Y0"]), ["G0 F4800", "G1 X1 Y1 F1500", "G1 F900", "G0 X0 Y0"]);

// 9 file mẫu, cả dạng web tĩnh (G0 Z1 / G1 Z0) lẫn dạng server (G0 Z5 / G1 Z0 F300, G1 luôn có F):
// job MQTT đã chuẩn hóa phải chạy như file gốc trên firmware HTTP vừa khởi động — cùng thời gian bút,
// không cảnh báo, chỉ chênh vài ms do bỏ các đoạn 1 bước (dòng Z không còn gọi moveTo).
{
  const fs = require("fs"), path = require("path");
  const dir = path.join(__dirname, "fixtures", "gcode");
  const m0 = FM.create({ ...C.FW, endOfJob: null });
  const toServer = (t) => {
    let g1 = "1800";
    const out = [];
    for (const l of t.split(/\r?\n/)) {
      const u = l.trim().toUpperCase(), mf = /^G1 F(\d+)$/.exec(u);
      if (mf) { g1 = mf[1]; continue; }
      if (/^G0 F\d+$/.test(u)) continue;
      out.push(u === "G0 Z1" ? "G0 Z5" : u === "G1 Z0" ? "G1 Z0 F300" : /^G1 X/.test(u) && !/ F/.test(u) ? `${u} F${g1}` : l);
    }
    return out.join("\n");
  };
  for (const f of fs.readdirSync(dir)) {
    const web = fs.readFileSync(path.join(dir, f), "utf8");
    for (const [form, t] of [["web", web], ["server", toServer(web)]]) {
      const h = m0.estimateJob(t, { jobMode: "http" }), q = m0.estimateJob(t, { jobMode: "mqtt" });
      assert.strictEqual(q.penMs, h.penMs, `${f} (${form}): thời gian bút`);
      assert.strictEqual(q.penChanges, h.penChanges, `${f} (${form}): số lần đổi bút`);
      assert.deepStrictEqual(q.warnings, [], `${f} (${form}): cảnh báo`);
      assert.ok(Math.abs(q.timeSec - h.timeSec) < 0.05, `${f} (${form}): MQTT ${q.timeSec} s, HTTP ${h.timeSec} s`);
    }
  }
}

// Cảnh báo: chỉ khi dòng Z KHÔNG được đổi thành lệnh bút
const warned = (line, fn = N) => { const w = []; fn(line, (x) => w.push(x)); return w.length; };
assert.strictEqual(warned("G21 G90 G1 Z0"), 1);
assert.strictEqual(warned("G1 Z0 F300"), 0);
assert.strictEqual(warned("G0 Z1"), 0);
assert.strictEqual(warned("G1 X1 Y1 F300"), 0);

// Z_MAP_MODE 1 (tuyến tính): góc trung gian KHÔNG đổi thành lệnh bút, giữ nguyên dòng (bỏ F) + cảnh báo
const lin = FM.create({ ...C.FW, zMapMode: 1, zLinearMin: 0, zLinearMax: 1, zAngleMin: 50, zAngleMax: 105, zAngleUp: 105, zAngleDown: 50 });
assert.strictEqual(lin.zValueToAngle(1), 105);
assert.strictEqual(lin.zValueToAngle(5), 105);    // kẹp t vào [0..1]
assert.strictEqual(lin.zValueToAngle(0), 50);
assert.strictEqual(lin.zValueToAngle(0.5), 78);   // (int)(50 + 0.5·55 + 0.5) = 78
assert.strictEqual(lin.normalizeJobLine("G0 Z1"), "PENUP");
assert.strictEqual(lin.normalizeJobLine("G1 Z0 F300"), "PENDOWN");
assert.strictEqual(lin.normalizeJobLine("G1 Z0.5 F300"), "G1 Z0.5");
assert.strictEqual(warned("G1 Z0.5 F300", lin.normalizeJobLine), 1);

// Mô hình dùng đúng hằng số đang chạy trên máy (check-firmware-profile.js kiểm FW của core.js
// và machine-profile.json khớp #define trong .ino; ở đây kiểm các hằng số zValueToAngle cần có mặt)
for (const k of ["zMapMode", "zLinearMin", "zLinearMax", "zAngleMin", "zAngleMax", "zAngleUp", "zAngleDown"]) {
  assert.ok(Number.isFinite(C.FW[k]), `core.js FW thiếu ${k}`);
}

// PENUP/PENDOWN tốn đúng thời gian như dòng Z cũ (zServoMoveTo + zServoWaitDone = PEN_MOVE_MS)
const NL = String.fromCharCode(10);
const pen = m.estimateJob(["PENDOWN", "PENUP"].join(NL), { jobMode: "http" });
const zl = m.estimateJob(["G1 Z0", "G0 Z5"].join(NL), { jobMode: "http" });
assert.strictEqual(pen.penMs, 2 * m.PEN_MOVE_MS);
assert.strictEqual(pen.penMs, zl.penMs);
assert.strictEqual(pen.penDowns, 1);

// Không vượt MAX_LINE_LEN khi thêm F
const long = "G0 X1 Y2" + " ".repeat(C.FW.maxLineLen - 10);
assert.ok(N(long.trim()).length <= C.FW.maxLineLen);
const nearMax = "G0 X" + "1".repeat(C.FW.maxLineLen - 4);
assert.strictEqual(N(nearMax), nearMax, "dòng sát 96 ký tự: không thêm F");

// Mô hình job MQTT: F300 trên dòng hạ bút không làm chậm nét G1 không có F
const job = ["G21", "G90", "G0 Z5", "G0 X10 Y10", "G1 Z0 F300", "G1 X60 Y10", "G0 Z5", "G0 X0 Y0", "M2"].join("\n");
const http = m.estimateJob(job, { jobMode: "http" });
const mqtt = m.estimateJob(job, { jobMode: "mqtt" });
assert.ok(mqtt.moveUs < http.moveUs, "job MQTT: nét 50 mm phải chạy ở feed mặc định, không ở 5 mm/s");
// Job MQTT không có G28 tự động; bút luôn nâng ở cuối
const noLift = m.estimateJob("G21\nG90\nG0 Z5\nG0 X10 Y10\nG1 Z0 F300\nG1 X20 Y10 F1800", { jobMode: "mqtt" });
assert.strictEqual(noLift.penChanges, 2, "cuối job MQTT luôn nâng bút");
assert.strictEqual(noLift.homeReturnLen, 0, "job MQTT không tự về gốc");

// Firmware đọc số bằng String::toFloat() = (float)atof() (arduino-esp32 WString.cpp): cú pháp strtod.
// tools/check-job-logic.js so cùng các ca này với atof thật (g++); ở đây giữ vài ca để chạy không cần g++.
for (const [s, want] of [["1e2", 100], ["0x10", 16], ["0x1p3", 8], ["-.5", -0.5], ["1e", 1], ["abc", 0], ["0x", 0], ["  +3x", 3]]) {
  assert.strictEqual(FM.toFloatArduino(s), want, `toFloatArduino("${s}")`);
}
assert.ok(Number.isNaN(FM.toFloatArduino("nan")) && FM.toFloatArduino("-INF") === -Infinity);
// Có tham số = có khóa (hasParm), kể cả khi giá trị không phải số
assert.strictEqual(N("G1 XNAN"), "G1 XNAN F1500");
assert.strictEqual(N("G1 X1e2 Y0"), "G1 X1E2 Y0 F1500");   // dòng viết lại được in hoa

console.log(`OK: ${cases.length} cặp normalizeJobLine + cảnh báo + Z_MAP_MODE 1 + thời gian lệnh bút + 4 kiểm tra mô hình job MQTT + đọc số kiểu atof`);
