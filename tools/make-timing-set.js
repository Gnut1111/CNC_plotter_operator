#!/usr/bin/env node
// Sinh bộ 3 bản vẽ để đo THỜI GIAN VẼ THẬT bằng đồng hồ, kiểm sai số mô hình firmware.
//   node tools/make-timing-set.js
// Ghi docs/timing/*.gcode và tạo (nếu chưa có) docs/timing/measurements.json.
// Sau khi vẽ thật, điền measuredSeconds; server/test/timing.test.js sẽ đòi sai số < 10 %.
const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const { convert } = require("../server/src/converter");
const { profile, validateGcode } = require("../server/src/machine-profile");
const { estimateGcode } = require("../server/src/firmware-model");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "docs", "timing");
const SET = [
  { id: "lineart", image: "docs/samples/lineart.png", note: "đường tâm, nhiều đoạn ngắn", params: { mode: "centerline", widthMm: 300, heightMm: 300 } },
  { id: "logo-fill", image: "docs/samples/logo.png", note: "tô gạch: nhiều đoạn thẳng dài, đổi chiều liên tục", params: { mode: "fill", widthMm: 120, heightMm: 120 } },
  { id: "feed-ladder", gcodeFrom: "docs/feed-ladder.gcode", note: "thang feed (tools/feed-ladder.js): nhiều lần nâng/hạ bút, 5 mức F" },
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const mfile = path.join(OUT, "measurements.json");
  const existing = fs.existsSync(mfile) ? JSON.parse(fs.readFileSync(mfile, "utf8")) : null;
  const entries = [];
  for (const item of SET) {
    const gcode = item.gcodeFrom
      ? fs.readFileSync(path.join(ROOT, item.gcodeFrom), "utf8")
      : (await convert(fs.readFileSync(path.join(ROOT, item.image)), item.params, profile.workArea)).gcode;
    const err = validateGcode(gcode, profile.workArea);
    if (err) throw new Error(`${item.id}: ${err}`);
    const file = `${item.id}.gcode`;
    fs.writeFileSync(path.join(OUT, file), gcode);
    const est = estimateGcode(gcode);
    const sha = crypto.createHash("sha256").update(gcode.replace(/\r\n/g, "\n")).digest("hex");
    const old = existing?.drawings?.find((d) => d.file === file);
    const keep = old && old.gcodeSha256 === sha;
    if (old?.measuredSeconds != null && !keep) {
      console.warn(`!! ${file} đã đổi nội dung — bỏ số đo cũ ${old.measuredSeconds} s (lưu ở staleMeasuredSeconds). Cần đo lại.`);
    }
    entries.push({
      file, gcodeSha256: sha, source: item.image ?? item.gcodeFrom, params: item.params ?? null, note: item.note,
      measuredSeconds: keep ? old.measuredSeconds : null,
      measuredBy: keep ? old.measuredBy : null, measuredOn: keep ? old.measuredOn : null,
      ...(old?.measuredSeconds != null && !keep ? { staleMeasuredSeconds: old.measuredSeconds } : {}),
    });
    console.log(`${file.padEnd(16)} ${gcode.split("\n").length - 1} dòng, ${est.penDowns} lần hạ bút, ước tính ${est.seconds} s (${est.minutes} phút)`);
  }
  const doc = {
    $comment: [
      "Thời gian vẽ thật đo bằng đồng hồ. Bấm giờ từ lúc máy nhận file tới lúc bút nâng lên và về gốc xong.",
      "Trước mỗi lần đo: khởi động lại ESP32 (xóa F modal còn sót từ lần chạy trước), đặt bút ở gốc.",
      "measuredSeconds để null cho tới khi đo. Đo lại thì ghi số trung bình.",
      "Nếu G-code trong thư mục này được sinh lại (đổi profile, đổi converter), phải đo lại.",
    ],
    firmware: existing?.firmware ?? "esp32s3_plotter @ b3c811101463e83c7d1d800a2740df39a05971a2 (HTTP) — ghi rõ bản firmware đã dùng khi đo",
    toleranceRatio: 0.10,
    drawings: entries,
  };
  fs.writeFileSync(mfile, JSON.stringify(doc, null, 2) + "\n");
  console.log(`Đã ghi ${path.relative(ROOT, mfile)}`);
})().catch((e) => { console.error(e); process.exit(1); });
