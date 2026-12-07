#!/usr/bin/env node
// Kiểm logic core 0 của firmware MQTT (firmware/esp32s3_mqtt/job_logic.h) trên máy tính:
//   - biên dịch job_logic.h bằng g++ cùng #define + zValueToAngle() TRÍCH THẲNG từ esp32s3_plotter.ino
//     (không chép tay hằng số), và WORK_AREA_* từ esp32s3_mqtt.ino;
//   - so từng dòng chuẩn hóa với gcode-converter/js/firmware-model.js (normalizeJobLine), trên các ca
//     thử và 9 file mẫu × 2 dạng (web tĩnh, server);
//   - so đọc tham số (hasParm/parseParm, atof) và zValueToAngle (Z_MAP_MODE 0 và 1) với JS;
//   - kiểm bộ quét job (G91_NOT_ALLOWED, OUT_OF_BOUNDS), base64, JSON và jog (dò mọi vị trí X/Y).
//   node tools/check-job-logic.js     (exit 1 nếu lệch; không có g++ → in SKIP, exit 0)
// Đặt CXX=<đường dẫn g++> nếu g++ không nằm trong PATH.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const { extractMotionCore } = require("./check-motion-core");

const ROOT = path.resolve(__dirname, "..");
const HTTP_INO = path.join(ROOT, "gcode-converter", "esp32s3_plotter", "esp32s3_plotter.ino");
const MQTT_DIR = path.join(ROOT, "firmware", "esp32s3_mqtt");
const FM = require(path.join(ROOT, "gcode-converter", "js", "firmware-model.js"));

function findCxx() {
  for (const c of [process.env.CXX, "g++", "c++", "clang++"].filter(Boolean)) {
    const r = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return c;
  }
  return null;
}

/** gen_fw.h: #define dạng đối tượng của khối chuyển động + zValueToAngle(), nguyên văn từ .ino. */
function genFwHeader(zMapMode) {
  const core = extractMotionCore(fs.readFileSync(HTTP_INO, "utf8"));
  const defines = core.split("\n").filter((l) => /^#define\s+[A-Z0-9_]+\s+\S/.test(l));
  const fn = /int zValueToAngle\(float zVal\) \{[\s\S]*?\n\}\n/.exec(core);
  if (!fn) throw new Error("không thấy zValueToAngle() trong khối chuyển động");
  const mqtt = fs.readFileSync(path.join(MQTT_DIR, "esp32s3_mqtt.ino"), "utf8").replace(/\r\n/g, "\n");
  const area = mqtt.split("\n").filter((l) => /^#define\s+WORK_AREA_[XY]_MM\s/.test(l));
  if (area.length !== 2) throw new Error("esp32s3_mqtt.ino thiếu #define WORK_AREA_X_MM / WORK_AREA_Y_MM");
  const defs = defines.map((l) => (zMapMode != null && /^#define\s+Z_MAP_MODE\s/.test(l) ? `#define Z_MAP_MODE ${zMapMode}` : l));
  return [
    "// SINH TỰ ĐỘNG bởi tools/check-job-logic.js từ esp32s3_plotter.ino + esp32s3_mqtt.ino — không sửa",
    "#pragma once",
    "#include <math.h>",
    "#define constrain(amt, low, high) ((amt) < (low) ? (low) : ((amt) > (high) ? (high) : (amt)))",
    ...defs, ...area, fn[0],
  ].join("\n") + "\n";
}

function build(cxx, dir, zMapMode) {
  const gen = path.join(dir, `gen${zMapMode ?? ""}`);
  fs.mkdirSync(gen, { recursive: true });
  fs.writeFileSync(path.join(gen, "gen_fw.h"), genFwHeader(zMapMode));
  const exe = path.join(dir, `harness${zMapMode ?? ""}${process.platform === "win32" ? ".exe" : ""}`);
  execFileSync(cxx, ["-std=c++17", "-O1", "-ffp-contract=off", "-Wall", "-Wno-unused-function",
    "-I", gen, "-I", MQTT_DIR, path.join(__dirname, "job-logic-harness.cpp"), "-o", exe], { stdio: ["ignore", "inherit", "inherit"] });
  return exe;
}

const run = (exe, args, input = "") => {
  const r = spawnSync(exe, args, { input, encoding: "utf8", maxBuffer: 64 << 20 });
  return { status: r.status, out: r.stdout.split(/\r?\n/).filter((l, i, a) => i < a.length - 1 || l !== "") };
};

function main() {
  const cxx = findCxx();
  if (!cxx) { console.log("SKIP: không có g++ (đặt CXX=...) — chưa kiểm job_logic.h"); return 0; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "joblogic-"));
  const problems = [];
  const fail = (m) => { problems.push(m); };
  try {
    const exe = build(cxx, dir, null);
    const exe1 = build(cxx, dir, 1);
    const profile = JSON.parse(fs.readFileSync(path.join(ROOT, "machine-profile.json"), "utf8"));
    const C = require(path.join(ROOT, "gcode-converter", "js", "core.js"));
    const FW = C.FW;
    const model = FM.create(FW);

    // 1. Đọc tham số: hasParm/parseParm (atof)
    const parmCases = [["X", "G1 X10 Y20"], ["Y", "G1 X10 Y20.5"], ["X", "G1 X1e2"], ["X", "G1 X0x10"], ["X", "G1 X0x1p3"],
      ["X", "G1 X-.5"], ["X", "G1 X+3"], ["X", "G1 XNAN"], ["X", "G1 Xinf"], ["X", "G1 X"], ["X", "G1 AX5"], ["X", "X7 Y1"],
      ["Z", "G0\tZ5"], ["F", "G1 X1 F1e3"], ["X", "G1 X 5"], ["X", "G1 X1.5.5"], ["X", "G1 X1e"], ["Y", "G1 X1"]];
    const pr = run(exe, ["parm"], parmCases.map(([k, l]) => `${k}\t${l}`).join("\n") + "\n").out;
    parmCases.forEach(([k, l], i) => {
      const [has, v] = (pr[i] || "").split(" ");
      const js = Math.fround(FM.fwParm(l, k)), jsHas = FM.fwHas(l, k);
      const cv = v === "nan" ? NaN : v === "inf" ? Infinity : v === "-inf" ? -Infinity : Number(v);
      const same = (Number.isNaN(js) && Number.isNaN(cv)) || Math.fround(cv) === js;
      if (String(jsHas ? 1 : 0) !== has || !same) fail(`đọc tham số ${k} trong "${l}": C có=${has} giá trị=${v}, JS có=${jsHas} giá trị=${js}`);
    });

    // 2. zValueToAngle: firmware (trích từ .ino) == JS, cả Z_MAP_MODE 0 và 1
    const zs = ["5", "1", "0.001", "0", "-0", "-0.5", "0.5", "0.25", "0.75", "0.999", "1.5", "-3", "2", "1e-7", "0.4999", "0.5001"];
    for (const [mode, e] of [[0, exe], [1, exe1]]) {
      const out = run(e, ["zang"], zs.join("\n") + "\n").out;
      const fwm = { ...FW, zMapMode: mode };
      zs.forEach((z, i) => {
        const js = FM.zValueToAngle(FM.toFloatArduino(z), fwm);
        if (Number(out[i]) !== js) fail(`zValueToAngle(${z}) Z_MAP_MODE ${mode}: firmware ${out[i]}, JS ${js}`);
      });
    }

    // 3. Chuẩn hóa: ca thử (giống test/run-normalize-tests.js + ca biên)
    const cases = [
      "G1 Z0 F300", "G1 Z0", "g1 z0 f300", "G0 Z5", "G0 Z1", "G0 Z5 F600", "G1 Z5", "G0 Z5.0", "G1 Z2 F300", "G0 Z0.001",
      "G01 Z0.000 F60", "G01 Z-0.5 F120", "G21 G90 G1 Z0 F300", "G1 Z0 AX5 F300", "G1 X10 Z0 F300", "G1 Y10 Z0 F300",
      "G1 Z0 I1 F300", "G1 Z0 J1 F300", "G1 X10 Y20 F1800", "G0 X10 Y20", "G00 X10 Y20", "G0 X10 Y20 F4800", "M2", "G28",
      "G92 X0 Y0", "G21", "Z30", "G2 X10 Y0 I5 J0 F600", "#RESET",
      "G0 X1 Y1", "G0 F4800", "G0 X2 Y2", "#RESET", "G1 X1 Y1", "G1 F1800", "G1 X2 Y2", "#RESET",
      "G2 X10 Y0 I5 J0", "G1 X1 Y1 F600", "G3 X0 Y0 I5 J0", "#RESET", "G1 Z0 F300", "G1 X1 Y1", "#RESET",
      "G0 F4800", "G1 X1 Y1", "G1 F900", "G0 X0 Y0", "#RESET",
      // biên: tab, chữ thường, G0 trống, G1 không tọa độ, số dạng mũ/hex, F dạng mũ, dòng sát 96 ký tự
      "G1\tX5\tY5", "g0 x3 y4", "G0", "G1", "G1 F1e3", "#RESET", "G1 X1e2 Y0", "G0 X0x10 Y1", "G90 G0 X1 Y1", "G91 G1 X1 Y1",
      "#RESET", "G1 X1 Y1 " + "A".repeat(80), "G1 X1 Y1 " + "B".repeat(81), "G1 X1 Y1 " + "C".repeat(90),
      "#RESET", "G1 Z0.5 F100", "G0 Z0.5", "G1 Z F300", "G1 ZZ", "G4 P100", "M3 S500", "PENUP", "G1 Z0 F300 X",
    ];
    {
      const out = run(exe, ["lines"], cases.join("\n") + "\n").out;
      let st = FM.newJobState(), k = 0;
      for (const l of cases) {
        if (l === "#RESET") { st = FM.newJobState(); continue; }
        let w = 0;
        const js = FM.normalizeJobLine(l, FW, () => w++, st);
        const [c, cw] = (out[k++] || "").split("\t");
        if (c !== js || Number(cw) !== w) fail(`chuẩn hóa "${l}": firmware "${c}" (${cw} cảnh báo), JS "${js}" (${w} cảnh báo)`);
      }
    }

    // 4. Chuẩn hóa: 9 file mẫu × 2 dạng, và bộ quét không được báo lỗi file hợp lệ
    const fixDir = path.join(ROOT, "gcode-converter", "test", "fixtures", "gcode");
    const toServer = (t) => {     // giống test/run-normalize-tests.js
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
    let fixtureLines = 0, fixtures = 0;
    for (const f of fs.readdirSync(fixDir)) {
      const web = fs.readFileSync(path.join(fixDir, f), "utf8");
      for (const [form, text] of [["web", web], ["server", toServer(web)]]) {
        const p = path.join(dir, `${form}-${f}`);
        fs.writeFileSync(p, text);
        const out = run(exe, ["file", p]).out;
        const st = FM.newJobState(), js = [];
        for (const raw of text.split("\n")) {
          let line = raw.trim();
          const sc = line.indexOf(";");
          if (sc >= 0) line = line.substring(0, sc).trim();
          if (!line || line[0] === "(") continue;
          let w = 0;
          js.push(`${FM.normalizeJobLine(line, FW, () => w++, st)}\t${w}`);
        }
        if (out.length !== js.length) fail(`${form}/${f}: firmware ${out.length} dòng, JS ${js.length} dòng`);
        for (let i = 0; i < Math.min(out.length, js.length); i++) {
          if (out[i] !== js[i]) { fail(`${form}/${f} dòng job ${i + 1}: firmware "${out[i]}", JS "${js[i]}"`); break; }
        }
        fixtureLines += js.length; fixtures++;
        const scan = run(exe, ["scan", p, "0", "0"]).out[0];
        if (!scan || scan.split(" ")[0] !== "0") fail(`${form}/${f}: bộ quét báo "${scan}" cho file hợp lệ`);
      }
    }

    // 5. Bộ quét: ca biết trước kết quả. "<lỗi> <dòng>" (1 = G91_NOT_ALLOWED, 2 = OUT_OF_BOUNDS)
    const W = profile.workArea.width, H = profile.workArea.height;
    const scanCases = [
      ["G21\nG90\nG0 X10 Y10\nG1 X20 Y20 F600\nM2\n", "0 0"],
      ["G21\nG91\nG1 X1 Y1\n", "1 2"],
      ["G90 G91 G1 X1\n", "1 1"],
      ["G1 X1 (G91) Y1\n", "0 0"],                             // G91 trong ngoặc là chú thích
      ["; G91\nG1 X1 Y1 ; G91\n", "0 0"],
      [`G0 X${W} Y${H}\n`, "0 0"],
      [`G0 X${W + 0.1} Y0\n`, "2 1"],
      [`G0 X0 Y${H + 1}\n`, "2 1"],
      ["G0 X-1 Y0\n", "2 1"],
      ["G0 X1 Y1\nG1 Y-0.5\n", "2 2"],
      ["G20\nG0 X13.7 Y1\n", "0 0"],                           // 347.98 mm
      ["G20\nG0 X13.8 Y1\n", "2 2"],                           // 350.52 mm
      ["G0 X340 Y100\nG2 X340 Y120 I0 J10\n", "0 0"],           // cung trong vùng
      ["G0 X345 Y100\nG3 X345 Y120 I0 J10\n", "2 2"],           // đi ngược chiều: phình sang phải tới X 355
      ["G0 X10 Y10\nG92 X0 Y0\nG0 X-5 Y-5\n", "0 0"],           // G92: X-5 logic = X5 vật lý
      ["G0 X10 Y10\nG92 X0 Y0\nG0 X-11 Y0\n", "2 3"],
      ["G0 X10 Y10\nG28\n", "0 0"],
      [`G1 X1 Y1 ${"A".repeat(86)} G91\n`, "0 0"],              // G91 nằm sau ký tự thứ 96: queueLine cắt bỏ
    ];
    scanCases.forEach(([text, want], i) => {
      const p = path.join(dir, `scan${i}.gcode`);
      fs.writeFileSync(p, text);
      const got = run(exe, ["scan", p, "0", "0"]).out[0] || "";
      if (got.split(" ").slice(0, 2).join(" ") !== want) fail(`quét ca ${i + 1} ${JSON.stringify(text)}: được "${got}", cần "${want} …"`);
    });
    {  // bắt đầu từ vị trí hiện tại khác 0
      const p = path.join(dir, "scan-start.gcode");
      fs.writeFileSync(p, "G1 Y1\n");
      const sx = Math.trunc(Math.fround(W) * FW.stepsPerMmX) + 1;
      const got = run(exe, ["scan", p, String(sx), "0"]).out[0] || "";
      if (!got.startsWith("2 1")) fail(`quét từ X ngoài vùng: được "${got}", cần "2 1 …"`);
    }

    // 6. Base64 so với Buffer của Node
    const bufs = [0, 1, 2, 3, 4, 5, 2046, 2047, 2048].map((n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 131 + n * 7) & 255)));
    const bad = ["abc", "ab=c", "a===", "ab$d", "=abc", "abc=d==="];
    const b64 = run(exe, ["b64"], bufs.map((b) => b.toString("base64")).concat(bad).join("\n") + "\n").out;
    bufs.forEach((b, i) => { if (b64[i] !== b.toString("hex")) fail(`base64 ${b.length} byte giải mã sai`); });
    bad.forEach((s, i) => { if (b64[bufs.length + i] !== "ERR") fail(`base64 "${s}" phải bị từ chối, được "${b64[bufs.length + i]}"`); });

    // 7. JSON tối giản
    const jsonCases = [
      ["cmd", '{"cmd":"START_JOB","jobId":12,"size":48213,"chunks":24,"crc32":3735928559}', "s\tSTART_JOB\t-"],
      ["crc32", '{"cmd":"START_JOB","jobId":12,"size":48213,"chunks":24,"crc32":3735928559}', "n\t3735928559\t3735928559"],
      ["jobId", '{ "cmd" : "PAUSE" , "jobId" : 7 }', "n\t7\t7"],
      ["jobId", '{"cmd":"HOME"}', "-\t\t-"],
      ["jobId", '{"x":{"jobId":5},"jobId":6}', "n\t6\t6"],
      ["jobId", '{"s":"\\"jobId\\":9","jobId":3}', "n\t3\t3"],
      ["jobId", '{"jobId":-1}', "n\t-1\t-"],
      ["jobId", '{"jobId":1.5}', "n\t1.5\t-"],
      ["jobId", '{"jobId":4294967296}', "n\t4294967296\t-"],
      ["jobId", '{"jobId":null}', "n\tnull\t-"],
      ["data", '{"jobId":1,"seq":0,"data":"QUJD"}', "s\tQUJD\t-"],
      ["dx", '{"cmd":"JOG","dx":-1.5,"dy":0}', "n\t-1.5\t-"],
    ];
    const jo = run(exe, ["json"], jsonCases.map(([k, j]) => `${k}\t${j}`).join("\n") + "\n").out;
    jsonCases.forEach(([k, j, want], i) => { if (jo[i] !== want) fail(`JSON ${k} trong ${j}: được "${jo[i]}", cần "${want}"`); });

    // 8. Jog: dò mọi vị trí
    const jog = run(exe, ["jog"]);
    if (jog.status !== 0) fail(`jog: ${jog.out.join(" | ")}`);

    if (!problems.length) {
      console.log(`job_logic.h (g++): đọc tham số ${parmCases.length} ca, zValueToAngle ${zs.length}×2 chế độ, chuẩn hóa ${cases.length} ca + ${fixtures} file (${fixtureLines} dòng) khớp JS;`);
      console.log(`  quét ${scanCases.length + 1} ca, base64 ${bufs.length + bad.length} ca, JSON ${jsonCases.length} ca; ${jog.out[0]}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (problems.length) {
    console.error("job_logic.h LỆCH:\n  - " + problems.join("\n  - "));
    return 1;
  }
  console.log("OK: logic core 0 của firmware MQTT khớp mô hình JS và các ca kiểm");
  return 0;
}

if (require.main === module) process.exit(main());
module.exports = { main, genFwHeader };
