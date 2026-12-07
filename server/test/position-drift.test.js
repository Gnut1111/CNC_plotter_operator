// Sai số vị trí của firmware (mô phỏng float32, tools/position-drift.js): bị chặn hay tích lũy.
// Xem docs/machine-profile.md, mục "Độ chính xác vị trí".
const assert = require("node:assert/strict");
const test = require("node:test");
const { scenarios, machine } = require("../../tools/position-drift");

test("G1 X Y tuyệt đối (dạng server/web sinh ra): sai số bị chặn dưới 2 bước mỗi trục", () => {
  const r = scenarios.absolute(2000);
  assert.ok(r.maxStepsX < 2 && r.maxStepsY < 2, JSON.stringify(r));
  assert.ok(r.maxMm < 0.03, `lớn nhất ${r.maxMm} mm`);
});

test("dòng thiếu trục Y hoặc dòng chỉ có Z: lệch tối đa 1 bước, không tích lũy", () => {
  assert.equal(scenarios.missingAxis((i) => `G1 X${(i * 0.15).toFixed(3)}`).worstSteps, 1);
  assert.equal(scenarios.missingAxis((i) => (i % 2 ? "G1 Z0 F300" : "G0 Z5")).worstSteps, 1);
});

test("PENUP/PENDOWN không đổi vị trí (lý do đổi dòng bút thành lệnh bút ở core 0)", () => {
  for (let y0 = 0; y0 <= 350 * 79; y0++) {
    const m = machine(); m.line(`G92 X0 Y${(y0 / 79).toFixed(6)}`);
    const start = m.pos()[1];
    for (let i = 0; i < 4; i++) m.line(i % 2 ? "PENDOWN" : "PENUP");
    assert.equal(m.pos()[1], start);
  }
});

test("chuỗi cung G2/G3 nối nhau: sai số bị chặn", () => {
  assert.ok(scenarios.arcs(2000).maxMm < 0.03);
});

test("G91 tương đối TÍCH LŨY (lý do cấm G91 trong job)", () => {
  const r = scenarios.relative(2000);
  assert.ok(r.finalMm > 1, `G91 chỉ lệch ${r.finalMm} mm — nếu firmware đã sửa, xem lại quy tắc cấm G91`);
});
