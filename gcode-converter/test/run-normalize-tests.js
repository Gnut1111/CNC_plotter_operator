/* Unit test cho normalizeJobLine (js/firmware-model.js) — quy tắc core 0 của
   firmware MQTT. Firmware C++ phải cho đúng các cặp vào/ra dưới đây.
   node test/run-normalize-tests.js */
const assert = require("assert");
const FM = require("../js/firmware-model.js");
const C = require("../js/core.js");
const m = FM.create(C.FW);
const N = m.normalizeJobLine;

const cases = [
  // 1. Dòng chỉ gồm G0/G1 + Z (+F), Z đúng 5 hoặc 0 → lệnh bút (không qua moveTo, F bị bỏ)
  ["G1 Z0 F300", "PENDOWN"],
  ["G1 Z0", "PENDOWN"],
  ["g1 z0 f300", "PENDOWN"],
  ["G0 Z5", "PENUP"],
  ["G0 Z5 F600", "PENUP"],
  ["G1 Z5", "PENUP"],
  ["G0 Z5.0", "PENUP"],
  ["G01 Z0.000 F60", "PENDOWN"],
  // 2. Z khác 5/0, hoặc có thêm từ khác: KHÔNG đổi thành lệnh bút, chỉ bỏ F (kèm cảnh báo)
  ["G01 Z-0.5 F120", "G01 Z-0.5"],
  ["G1 Z2 F300", "G1 Z2"],
  ["G0 Z4.9", "G0 Z4.9 F3000"],           // G0 không có F → thêm rapid mặc định
  ["G0 Z10 F600", "G0 Z10 F3000"],
  ["G21 G90 G1 Z0 F300", "G21 G90 G1 Z0"],// đổi thành PENDOWN sẽ làm mất G21 G90
  ["G1 Z0 AX5 F300", "G1 Z0 AX5"],        // "AX5" không phải từ X, nhưng là từ lạ → không đổi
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

// Cảnh báo: chỉ khi dòng Z KHÔNG được đổi thành lệnh bút
const warned = (line) => { const w = []; N(line, (x) => w.push(x)); return w.length; };
assert.strictEqual(warned("G1 Z2 F300"), 1);
assert.strictEqual(warned("G21 G90 G1 Z0"), 1);
assert.strictEqual(warned("G1 Z0 F300"), 0);
assert.strictEqual(warned("G1 X1 Y1 F300"), 0);

// Hai giá trị Z được đổi phải đúng là dòng bút của server (profile.penLiftMax = 5, hạ bút Z0)
const profile = require("../../machine-profile.json");
assert.strictEqual(FM.PEN_UP_Z, profile.penLiftMax, "PEN_UP_Z lệch machine-profile.json penLiftMax");
assert.strictEqual(FM.PEN_DOWN_Z, 0);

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

console.log(`OK: ${cases.length} cặp normalizeJobLine + cảnh báo + thời gian lệnh bút + 4 kiểm tra mô hình job MQTT`);
