#!/usr/bin/env node
// Chứng minh KHỐI CHUYỂN ĐỘNG của firmware MQTT giống từng byte bản HTTP đã kiểm chứng trên máy thật.
//   node tools/check-motion-core.js        (exit 1 nếu khác; chạy trong npm test của server)
//
// Khối chuyển động = từ mục "CẤU HÌNH CHÂN (ESP32-S3-N16R8)" tới hết motionTask() — chân, thông số máy,
// servo, STOP, parser (processGCode/executeLine), moveTo, arcInterpolate, motionTask.
// Trong firmware MQTT khối này nằm giữa hai marker BEGIN/END bên dưới; KHÔNG sửa tay bên trong.
// Mốc so sánh:
//   1. gcode-converter/esp32s3_plotter/esp32s3_plotter.ino (bản HTTP trong repo)
//   2. blob của commit mốc b3c81110 trong git (nếu có git) — bản đã nạp và chạy thật
// So sánh sau khi đổi CRLF → LF (git có thể checkout CRLF trên Windows).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const profile = JSON.parse(fs.readFileSync(path.join(ROOT, "machine-profile.json"), "utf8"));
const HTTP_INO = path.join(ROOT, "gcode-converter", "esp32s3_plotter", "esp32s3_plotter.ino");
const MQTT_INO = path.join(ROOT, "firmware", "esp32s3_mqtt", "esp32s3_mqtt.ino");
const REF_COMMIT = profile.firmwareRef.commit;
const REF_PATH = profile.firmwareRef.file; // đường dẫn trong repo gcode-converter gốc

const BEGIN = "// ==== BEGIN MOTION CORE (do not edit — chép nguyên từ esp32s3_plotter.ino, kiểm bằng tools/check-motion-core.js) ====";
const END = "// ==== END MOTION CORE ====";
const lf = (s) => s.replace(/\r\n/g, "\n");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Cắt khối chuyển động khỏi file .ino gốc (không có marker). */
function extractMotionCore(text) {
  text = lf(text);
  const anchor = text.indexOf("   CẤU HÌNH CHÂN (ESP32-S3-N16R8)");
  if (anchor < 0) throw new Error("không thấy mục 'CẤU HÌNH CHÂN (ESP32-S3-N16R8)'");
  const start = text.lastIndexOf("/* ====", anchor);
  const fn = text.indexOf("\nvoid motionTask(void*) {", anchor);
  if (fn < 0) throw new Error("không thấy motionTask()");
  const end = text.indexOf("\n}\n", fn);
  return text.slice(start, end + 3);
}

/** Lấy khối giữa hai marker trong firmware MQTT. */
function extractMarked(text) {
  text = lf(text);
  const b = text.indexOf(BEGIN + "\n"), e = text.indexOf(END);
  if (b < 0 || e < 0 || e < b) throw new Error("không thấy cặp marker BEGIN/END MOTION CORE");
  if (text.indexOf(BEGIN, b + 1) >= 0 || text.indexOf(END, e + 1) >= 0) throw new Error("marker MOTION CORE xuất hiện hơn một lần");
  return text.slice(b + BEGIN.length + 1, e);
}

function refFromGit() {
  try {
    return execFileSync("git", ["show", `${REF_COMMIT}:${REF_PATH}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
}

function check() {
  const problems = [], info = [];
  if (!fs.existsSync(MQTT_INO)) return { problems: ["chưa có firmware/esp32s3_mqtt/esp32s3_mqtt.ino"], info };
  let mqtt;
  try { mqtt = extractMarked(fs.readFileSync(MQTT_INO, "utf8")); } catch (e) { return { problems: [`esp32s3_mqtt.ino: ${e.message}`], info }; }
  info.push(`khối chuyển động MQTT: ${mqtt.split("\n").length - 1} dòng, sha256 ${sha(mqtt).slice(0, 16)}`);
  const refs = [["gcode-converter/esp32s3_plotter/esp32s3_plotter.ino", fs.readFileSync(HTTP_INO, "utf8")]];
  const git = refFromGit();
  if (git) refs.push([`commit mốc ${REF_COMMIT.slice(0, 8)}`, git]);
  else info.push(`không đọc được commit mốc ${REF_COMMIT.slice(0, 8)} qua git — chỉ so với bản HTTP trong repo`);
  for (const [name, text] of refs) {
    const ref = extractMotionCore(text);
    if (ref === mqtt) { info.push(`khớp từng byte với ${name}`); continue; }
    const a = ref.split("\n"), b = mqtt.split("\n");
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    problems.push(`khối chuyển động khác ${name} từ dòng ${i + 1} của khối:\n      gốc : ${JSON.stringify(a[i])}\n      MQTT: ${JSON.stringify(b[i])}`);
  }
  return { problems, info };
}

if (require.main === module) {
  const { problems, info } = check();
  for (const l of info) console.log(l);
  if (problems.length) {
    console.error("KHỐI CHUYỂN ĐỘNG BỊ SỬA:\n  - " + problems.join("\n  - "));
    process.exit(1);
  }
  console.log("OK: khối chuyển động của firmware MQTT giống bản đã kiểm chứng");
}

module.exports = { check, extractMotionCore, extractMarked, BEGIN, END };
