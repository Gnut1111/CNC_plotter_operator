/* Kiểm tra: tách estimateJob sang js/firmware-model.js KHÔNG đổi kết quả.
   test/fixtures/estimate-baseline.json được ghi bằng core.js TRƯỚC khi tách
   (commit 4b77a5c), trên 9 file G-code trong test/fixtures/gcode.
   node test/run-model-equivalence.js */
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const C = require("../js/core.js");

const DIR = path.join(__dirname, "fixtures");
const baseline = JSON.parse(fs.readFileSync(path.join(DIR, "estimate-baseline.json"), "utf8"));
let n = 0;
for (const [file, want] of Object.entries(baseline)) {
  const text = fs.readFileSync(path.join(DIR, "gcode", file), "utf8");
  // warnings: trường thêm sau (cảnh báo chuẩn hóa dòng của job MQTT), job HTTP luôn rỗng
  const { warnings, ...est } = C.estimateJob(text, C.DEFAULTS);
  assert.deepStrictEqual(warnings, [], `estimateJob cảnh báo ở chế độ HTTP: ${file}`);
  assert.deepStrictEqual(est, want.estimate, `estimateJob lệch: ${file}`);
  assert.deepStrictEqual(C.analyzeGcode(text, {}).est, want.analyze, `analyzeGcode lệch: ${file}`);
  n++;
}
console.log(`OK: ${n} file G-code cho kết quả giống hệt bản trước khi tách mô hình`);
