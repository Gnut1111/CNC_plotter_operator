// Sai số mô hình thời gian so với THỜI GIAN VẼ THẬT (đo bằng đồng hồ trên máy).
// Số đo nằm ở docs/timing/measurements.json; G-code ở docs/timing/*.gcode (tools/make-timing-set.js).
// Chưa có số đo → test được đánh dấu skip, KHÔNG coi là đạt.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { estimateGcode } = require("../src/firmware-model");

const DIR = path.resolve(__dirname, "..", "..", "docs", "timing");
const doc = JSON.parse(fs.readFileSync(path.join(DIR, "measurements.json"), "utf8"));

for (const d of doc.drawings) {
  const name = `thời gian ước lượng ${d.file} lệch < ${doc.toleranceRatio * 100}% so với đo thật`;
  if (d.measuredSeconds == null) {
    test(name, { skip: "chưa có số đo thật (điền measuredSeconds trong docs/timing/measurements.json)" }, () => {});
    continue;
  }
  test(name, () => {
    const gcode = fs.readFileSync(path.join(DIR, d.file), "utf8").replace(/\r\n/g, "\n");
    const sha = crypto.createHash("sha256").update(gcode).digest("hex");
    assert.equal(sha, d.gcodeSha256, `${d.file} đã đổi sau khi đo — số đo không còn dùng được, cần đo lại`);
    const est = estimateGcode(gcode).seconds;
    const err = Math.abs(est - d.measuredSeconds) / d.measuredSeconds;
    console.log(`${d.file}: ước lượng ${est} s, đo thật ${d.measuredSeconds} s, sai số ${(err * 100).toFixed(1)}%`);
    assert.ok(err < doc.toleranceRatio, `sai số ${(err * 100).toFixed(1)}% ≥ ${doc.toleranceRatio * 100}%`);
  });
}

test("bộ đo đủ 3 bản vẽ khác nhau", () => {
  assert.ok(new Set(doc.drawings.map((d) => d.file)).size >= 3);
});
