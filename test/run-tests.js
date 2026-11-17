/* Test Node (không cần trình duyệt):  node test/run-tests.js
   - Mô hình firmware (estimateJob) khớp hành vi pico_cnc.ino / esp32_plotter.ino
   - Định dạng G-code sinh ra chỉ gồm lệnh Pico hiểu
   - Test âm: bộ kiểm tra chặn G-code sai
   - Chạy pipeline trên ảnh PNG trong ../Anh_test (ảnh JPEG chạy bằng run-browser.js) */
"use strict";
const fs = require("fs");
const path = require("path");
const C = require("../js/core.js");
const { decodePng } = require("./lib.js");

let fail = 0;
const check = (name, cond, extra) => {
  if (!cond) fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
};
const D = C.DEFAULTS;

/* ---------- 1. Hằng số & mô hình firmware ---------- */
console.log("— Mô hình firmware");
check("thời gian nhấc/hạ bút = (105−50−1)·8 + 120 = 552 ms", C.PEN_MOVE_MS === 552 && D.penTimeMs === 552);
check("feed tối đa = MAX_SPEED_MM_S·60 = 4800 mm/min", D.maxFeed === 4800);
{
  const e = C.estimateJob("G21 G90\nG0 Z1\nG1 Z0\nG0 Z1\nG0 Z1\n", Object.assign({}, D, { lineOverheadMs: 0 }));
  check("bút chỉ tốn thời gian khi góc servo đổi (G0 Z1 lúc đang nhấc = 0)", e.penChanges === 2 && e.penMs === 2 * 552,
    `penChanges=${e.penChanges}`);
  check("ESP32 tự gửi G28 cuối job (5 dòng + G28 = 6 dòng gửi Pico)", e.linesSent === 6, `linesSent=${e.linesSent}`);
}
{
  // F modal riêng: G0 F không đổi tốc độ G1 → G1 dùng DEFAULT_FEED 25 mm/s
  const o = Object.assign({}, D, { lineOverheadMs: 0 });
  const a = C.estimateJob("G0 F4800\nG1 Z0\nG1 X100 Y0\nG0 Z1\n", o);            // G1 dùng mặc định 25 mm/s
  const b = C.estimateJob("G0 F4800\nG1 F4800\nG1 Z0\nG1 X100 Y0\nG0 Z1\n", o); // G1 80 mm/s
  const diff = (a.moveUs - b.moveUs) / 1e6;
  check("G0 F không ghi đè feed của G1 (100 mm ở 25 mm/s chậm hơn ở 80 mm/s ~2.5 s)",
    diff > 2.2 && diff < 3, `chênh ${diff.toFixed(2)} s`);
}
{
  // 1 đoạn 100 mm ở 80 mm/s: 8000 bước × (10 µs xung + 156 µs) + ramp
  const us = C.fwMoveTimeUs(8000, 80);
  // cruise 8000·166 µs = 1.328 s; ramp 640 bước mỗi đầu (d từ ~554 µs giảm về 156 µs) thêm ~0.29 s
  check("moveTo 100 mm @80 mm/s = 1.328 s cruise + ~0.29 s ramp", us > 1.58e6 && us < 1.66e6, `${(us / 1e6).toFixed(3)} s`);
  // đoạn ngắn 1 mm: ramp chiếm toàn bộ → chậm hơn nhiều so với 1/80 s
  const us1 = C.fwMoveTimeUs(80, 50);
  check("đoạn 1 mm @50 mm/s chậm hơn lý thuyết vì ramp theo bước", us1 > 1e6 / 50 * 1.5, `${(us1 / 1000).toFixed(1)} ms`);
}

/* ---------- 2. Định dạng G-code sinh ra ---------- */
console.log("— Định dạng G-code");
{
  const strokes = [[[20, 20], [30.004, 20], [30, 40.126]], [[50, 50], [60, 60]]];
  const g = C.generateGcode(strokes, D, { drawW: 1, drawH: 1, ox: 0, oy: 0 });
  const code = g.text.split("\n").filter((l) => l && !l.startsWith(";"));
  check("mở đầu: G21 G90 / G0 Z1 / G0 F4800 / G1 F3000",
    code.slice(0, 4).join("|") === "G21 G90|G0 Z1|G0 F4800|G1 F3000", code.slice(0, 4).join(" | "));
  check("mỗi nét: G0 X Y → G1 Z0 → G1 X Y … → G0 Z1",
    code.slice(4, 9).join("|") === "G0 X20 Y20|G1 Z0|G1 X30 Y20|G1 X30 Y40.13|G0 Z1", code.slice(4, 9).join(" | "));
  check("không có lệnh kết thúc (không G0 X10 Y10) — dòng cuối là G0 Z1", code[code.length - 1] === "G0 Z1");
  check("không có F trong thân (F modal đặt 1 lần)", !code.slice(4).some((l) => / F\d/.test(l)));
  check("tọa độ tối đa 2 chữ số thập phân", !g.text.match(/\d\.\d{3}/));
  check("G-code mẫu hợp lệ", C.validateGcode(g.text, D).ok);
}

/* ---------- 2b. Mẫu hiệu chuẩn ---------- */
console.log("— Mẫu hiệu chuẩn");
{
  const j = C.calibrationJob({});
  const code = j.gcode.text.split("\n").filter((l) => l && !l.startsWith(";"));
  check("G-code mẫu hiệu chuẩn hợp lệ", j.gcode.validation.ok, j.gcode.validation.errors.slice(0, 2).join("; "));
  // nét 1: vuông 100 mm
  const sq = j.strokes[0];
  const side = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  check("hình vuông 100 × 100 mm, khép kín",
    [0, 1, 2, 3].every((k) => Math.abs(side(sq[k], sq[k + 1]) - 100) < 1e-9) && sq[0][0] === sq[4][0] && sq[0][1] === sq[4][1]);
  // nét 2: tròn Ø80, 360 cạnh → 360 dòng G1 giữa G1 Z0 và G0 Z1 thứ hai
  const d2 = code.indexOf("G1 Z0", code.indexOf("G1 Z0") + 1);
  const g1 = code.slice(d2 + 1, code.indexOf("G0 Z1", d2)).length;
  const rmax = Math.max(...j.strokes[1].map(([x, y]) => Math.abs(Math.hypot(x - j.strokes[1][0][0] + 40, y - j.strokes[1][0][1]) - 40)));
  check("đường tròn Ø80 có đúng 360 cạnh", g1 === 360, `${g1} dòng G1, lệch bán kính ≤ ${rmax.toExponential(1)} mm`);
  // vạch: khoảng cách trong G-code (sau làm tròn 2 chữ số) đúng từng nhóm
  const xs = [...j.gcode.text.matchAll(/^G0 X([\d.]+) Y[\d.]+$/gm)].map((m) => +m[1]).slice(2);
  const ok = C.CALIB_SPACINGS.every((s, g) => xs.slice(g * 5, g * 5 + 5).every((x, i, a) => i === 0 || Math.abs(x - a[i - 1] - s) < 1e-6));
  check("vạch song song: 8 nhóm × 5 vạch, khoảng cách 2…0,2 mm chính xác sau làm tròn", ok && xs.length === 40,
    C.CALIB_SPACINGS.join(" / "));
  check("mọi vạch tiếp cận theo chiều +X (không đổi chiều X giữa các vạch)", xs.every((x, i) => i === 0 || x > xs[i - 1]));
}

/* ---------- 2c. File .gcode có sẵn (analyzeGcode) ---------- */
console.log("— File .gcode có sẵn");
{
  // Với file do web sinh: kết quả mô phỏng phải trùng estimateJob
  const j = C.calibrationJob({});
  const a = C.analyzeGcode(j.gcode.text, D), e = C.estimateJob(j.gcode.text, D);
  check("file web sinh: hợp lệ, thời gian/quãng đường trùng estimateJob",
    a.ok && Math.abs(a.est.timeSec - e.timeSec) < 1e-9 && Math.abs(a.est.drawLen - e.drawLen) < 1e-9 && a.est.linesSent === e.linesSent,
    `${a.est.timeSec.toFixed(2)} s vs ${e.timeSec.toFixed(2)} s`);
  check("file web sinh: nét xem trước = 42", a.strokes.length === 42, `${a.strokes.length}`);
  // File ngoài hợp lệ có cung G2/G3 (I/J), G4, comment, F riêng từng dòng
  const good = ["; tu Inkscape", "G21", "G90", "G0 X50 Y50", "G1 Z0 F1000", "G1 X100 Y50 F2000",
    "G2 X150 Y50 I25 J0", "G4 P200", "G0 Z1", "M18", "%"].join("\n");
  const g = C.analyzeGcode(good, D);
  check("file ngoài hợp lệ (G2 I/J, G4): không lỗi, có cảnh báo M18 và '%'", g.ok && g.warnings.length === 2,
    g.errors.concat(g.warnings).join(" | "));
  check("cung G2 bán kính 25: quãng vẽ ≈ 50 + 25π mm", Math.abs(g.est.drawLen - (50 + 25 * Math.PI)) < 0.5, g.est.drawLen.toFixed(2));
  check("G4 P200 cộng 0,2 s", g.est.dwellMs === 200);
  const bad = [
    ["thiếu dấu cách G1X10Y10", "G0 X20 Y20\nG1X30Y30\n", /thiếu dấu cách/],
    ["dòng tọa độ không có G (modal)", "G1 Z0\nG1 X20 Y20\nX30 Y30\n", /không có lệnh G/],
    ["số dòng N10", "N10 G0 X20 Y20\n", /số thứ tự dòng/],
    ["G2 dạng R", "G0 X20 Y20\nG2 X40 Y20 R10\n", /dạng R/],
    // G3 (ngược kim đồng hồ) từ (20,15) tới (40,15), tâm (30,15) r=10 → võng xuống y=5 < 10
    ["cung võng ra ngoài vùng (điểm đầu/cuối vẫn trong vùng)", "G0 X20 Y15\nG1 Z0\nG3 X40 Y15 I10 J0\nG0 Z1\n", /điểm trên cung/],
    ["STOP trong file", "G0 X20 Y20\nSTOP\n", /STOP nằm trong file/],
    ["M3 S1000", "M3 S1000\n", /M3\/M5/],
    ["dòng Z đứng một mình", "Z5\n", /GÓC SERVO/],
    ["dòng > 96 ký tự", "G1 X20 Y20 (" + "x".repeat(100) + ")\n", /Pico chỉ giữ 96/],
    ["G0 ngoài vùng", "G0 X5 Y5\n", /ngoài vùng/],
    // X330 nằm trong vùng 10..340; +20 theo G91 → X350 ra ngoài
    ["G91 tương đối ra ngoài vùng", "G0 X330 Y20\nG91\nG0 X20 Y0\nG90\n", /Dòng 3: điểm G0 X350/],
    ["vượt ngưỡng SPIFFS", "G0 X20 Y20\n".repeat(20), /vượt ngưỡng/, { maxFileKB: 0.1 }],
  ];
  for (const [name, text, re, extra] of bad) {
    const r = C.analyzeGcode(text, Object.assign({}, D, extra || {}));
    check(`file ngoài: chặn ${name}`, !r.ok && r.errors.some((m) => re.test(m)), r.ok ? "(không bị chặn)" : r.errors[0]);
  }
  const lineNo = C.analyzeGcode("G0 X20 Y20\nG0 X20 Y20\nG1X1\n", D);
  check("lỗi ghi đúng số dòng", /^Dòng 3:/.test(lineNo.errors[0]), lineNo.errors[0]);
}

/* ---------- 3. Test âm ---------- */
console.log("— Bộ kiểm tra phải chặn");
const neg = [
  ["điểm G0 ngoài vùng", "G21 G90\nG0 X5 Y20\n", /ngoài vùng/],
  ["điểm G1 ngoài vùng", "G0 X20 Y20\nG1 Z0\nG1 X395 Y20\nG0 Z1\n", /ngoài vùng/],
  ["dòng Z đứng một mình", "G0 X20 Y20\nZ0\n", /Z đứng một mình/],
  ["dùng M3", "M3 S1000\n", /M3\/M5/],
  ["dùng M5", "M5\n", /M3\/M5/],
  ["dòng quá 96 ký tự", "; " + "x".repeat(100) + "\n", /> 96/],
  ["2 lệnh trên 1 dòng", "G0 X20 Y20 G1 X30 Y30\n", /nhiều hơn 1 lệnh/],
  ["chế độ G91", "G91\nG0 X20 Y20\n", /G91/],
  ["F vượt 4800", "G1 F6000\n", /vượt 4800/],
  ["G0 khi bút đang hạ", "G0 X20 Y20\nG1 Z0\nG0 X30 Y30\nG0 Z1\n", /G0 khi bút đang hạ/],
  ["hạ bút sai dạng (G0 Z0)", "G0 Z0\nG0 Z1\n", /hạ bút phải là/],
  ["lệnh lạ (G28 trong file)", "G28\n", /không thuộc tập lệnh/],
  ["cuối file bút vẫn hạ", "G0 X20 Y20\nG1 Z0\nG1 X30 Y30\n", /bút vẫn đang hạ/],
  ["file vượt ngưỡng SPIFFS", "; " + "a".repeat(80) + "\n", /vượt ngưỡng/, { maxFileKB: 0.05 }],
];
for (const [name, text, re, extra] of neg) {
  const v = C.validateGcode(text, Object.assign({}, D, extra || {}));
  check(`chặn ${name}`, !v.ok && v.errors.some((e) => re.test(e)), v.ok ? "(không bị chặn)" : "");
}

/* ---------- 4. Ảnh PNG trong Anh_test ---------- */
console.log("— Ảnh PNG (../Anh_test)");
const dir = path.join(__dirname, "..", "..", "Anh_test");
if (fs.existsSync(dir)) {
  for (const f of fs.readdirSync(dir).filter((f) => /\.png$/i.test(f)).sort()) {
    const img = decodePng(fs.readFileSync(path.join(dir, f)));
    const pipe = C.createPipeline();
    pipe.setImage(img.rgba, img.w, img.h);
    const r = pipe.run({});
    const st = r.gcode.stats;
    check(`${f}: G-code hợp lệ`, r.gcode.validation.ok,
      `${st.strokes} nét, ${(st.timeSec / 60).toFixed(1)} ph, ${(st.bytes / 1000).toFixed(1)} KB` +
      (r.gcode.validation.ok ? "" : " → " + r.gcode.validation.errors.slice(0, 3).join("; ")));
  }
  {
    const img = decodePng(fs.readFileSync(path.join(dir, "4_hoat_hinh_meo.png")));
    const pipe = C.createPipeline();
    pipe.setImage(img.rgba, img.w, img.h);
    const big = pipe.run({ sizeMode: "width", sizeMm: 500 });
    check("chặn bản vẽ rộng 500 mm", !big.gcode.validation.ok && big.gcode.validation.outside > 0,
      `${big.gcode.validation.outside} điểm ngoài vùng`);
    const w150 = pipe.run({ sizeMode: "width", sizeMm: 150 });
    check("bản vẽ rộng đúng 150 mm, hợp lệ", w150.gcode.validation.ok && Math.abs(w150.mm.place.drawW - 150) < 1e-6);
    const on = pipe.run({}), off = pipe.run({ dotsAsCircles: false, smooth: false, fillHoles: false, cropToContent: false });
    const fullBox = off.mm.place.box.x0 === 0 && off.mm.place.box.y1 === off.bin.h;
    check("tắt công tắc phụ: bỏ chấm đặc, dùng cả khung ảnh (không cắt nền)", off.vec.dotsDropped === on.vec.dots &&
      on.vec.dots > 0 && fullBox && on.mm.place.box.x0 > 0, `chấm: ${on.vec.dots} → bỏ ${off.vec.dotsDropped}`);
  }
} else console.log("(không thấy thư mục ../Anh_test — bỏ qua)");

if (fail) { console.error(`\nFAIL: ${fail} test`); process.exit(1); }
console.log("\nOK: tất cả test đạt");
