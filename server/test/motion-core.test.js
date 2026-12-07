// tools/check-motion-core.js: khối chuyển động của firmware MQTT phải giống từng byte bản HTTP đã chạy thật.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { check, extractMotionCore, extractMarked, BEGIN, END } = require("../../tools/check-motion-core");

const ROOT = path.resolve(__dirname, "..", "..");
const HTTP = fs.readFileSync(path.join(ROOT, "gcode-converter/esp32s3_plotter/esp32s3_plotter.ino"), "utf8");

test("firmware MQTT giữ nguyên khối chuyển động", () => {
  const { problems } = check();
  assert.deepEqual(problems, []);
});

test("khối chuyển động bao từ cấu hình chân tới hết motionTask", () => {
  const core = extractMotionCore(HTTP);
  assert.match(core, /^\/\* =+\n   CẤU HÌNH CHÂN \(ESP32-S3-N16R8\)/);
  for (const fn of ["void moveTo(", "void arcInterpolate(", "void processGCode(", "void executeLine(", "void doStop(", "int zValueToAngle("]) {
    assert.ok(core.includes(fn), fn);
  }
  assert.ok(core.endsWith("    gDone = gDone + 1;\n  }\n}\n"));
});

test("bộ kiểm bắt được sửa một ký tự trong khối", () => {
  const core = extractMotionCore(HTTP);
  const wrap = (c) => `x\n${BEGIN}\n${c}${END}\ny\n`;
  assert.equal(extractMarked(wrap(core)), core);
  const tampered = core.replace("#define STEPS_PER_MM_Y", "#define STEPS_PER_MM_Y ");
  assert.notEqual(tampered, core);
  assert.notEqual(extractMarked(wrap(tampered)), core);
  assert.throws(() => extractMarked(`${BEGIN}\n${core}`), /marker/);
});
