#!/usr/bin/env node
// Kiểm các BẢN SAO hằng số máy khớp với machine-profile.json (nguồn duy nhất):
//   - #define trong firmware ESP32-S3 (.ino)
//   - FW và khung máy trong web tĩnh (gcode-converter/js/core.js)
// Bảng ánh xạ nằm trong machine-profile.json → "mirrors".
//   node tools/check-firmware-profile.js        (exit 1 nếu lệch)
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const PROFILE = JSON.parse(fs.readFileSync(path.join(ROOT, "machine-profile.json"), "utf8"));

// gcode-converter nhập bằng git subtree vào <repo>/gcode-converter.
const CONVERTER_DIRS = [path.join(ROOT, "gcode-converter")];
const firstExisting = (paths) => paths.find((p) => fs.existsSync(p));

function firmwareFiles() {
  const files = [];
  const mqtt = path.join(ROOT, "firmware", "esp32s3_mqtt", "esp32s3_mqtt.ino");
  if (fs.existsSync(mqtt)) files.push(mqtt);
  const http = firstExisting(CONVERTER_DIRS.map((d) => path.join(d, "esp32s3_plotter", "esp32s3_plotter.ino")));
  if (http) files.push(http);
  return files;
}

const get = (obj, dotted) => dotted.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);

function parseDefines(text) {
  const out = {};
  for (const m of text.matchAll(/^\s*#define\s+([A-Z0-9_]+)\s+([-+]?\d+(?:\.\d+)?)f?\b/gm)) out[m[1]] = Number(m[2]);
  return out;
}

function parseCoreFw(text) {
  const block = /const FW = \{([\s\S]*?)\n\s*\};/.exec(text);
  if (!block) throw new Error("Không tìm thấy khối `const FW = {…}` trong core.js");
  const out = {};
  for (const m of block[1].matchAll(/^\s*(\w+):\s*([-+]?\d+(?:\.\d+)?)\s*,/gm)) out[m[1]] = Number(m[2]);
  const frame = /frameW:\s*(\d+(?:\.\d+)?),\s*frameH:\s*(\d+(?:\.\d+)?)/.exec(text);
  if (frame) { out.frameW = Number(frame[1]); out.frameH = Number(frame[2]); }
  return out;
}

function check(profile = PROFILE) {
  const problems = [], checked = [];
  const files = firmwareFiles();
  if (!files.length) problems.push("Không tìm thấy file firmware .ino nào để kiểm.");
  for (const file of files) {
    const defs = parseDefines(fs.readFileSync(file, "utf8"));
    for (const [name, key] of Object.entries(profile.mirrors.firmware)) {
      const want = get(profile, key);
      if (!(name in defs)) problems.push(`${path.basename(file)}: thiếu #define ${name} (cần ${want} = ${key})`);
      else if (defs[name] !== want) problems.push(`${path.basename(file)}: ${name} = ${defs[name]}, machine-profile.json ${key} = ${want}`);
    }
    // Firmware kẹp mọi F về MAX_SPEED_MM_S (processGCode: constrain(pf/60, 0.1, MAX_SPEED_MM_S)).
    // Số feed trong JSON vượt trần sẽ bị kẹp âm thầm trên máy, còn ước lượng thời gian lại dùng số chưa kẹp.
    if ("MAX_SPEED_MM_S" in defs) {
      const cap = defs.MAX_SPEED_MM_S * 60;
      for (const key of ["drawFeedMax", "drawFeedDefault", "rapidFeed", "controlledTravelMax"]) {
        if (!(profile[key] <= cap)) problems.push(`${path.basename(file)}: ${key} = ${profile[key]} mm/phút vượt trần firmware kẹp MAX_SPEED_MM_S × 60 = ${cap}`);
      }
    }
    // Hằng số chỉ firmware MQTT có (soft limit của core 0)
    if (path.basename(file) === "esp32s3_mqtt.ino") {
      for (const [name, key] of Object.entries(profile.mirrors.firmwareMqtt || {})) {
        const want = get(profile, key);
        if (!(name in defs)) problems.push(`${path.basename(file)}: thiếu #define ${name} (cần ${want} = ${key})`);
        else if (defs[name] !== want) problems.push(`${path.basename(file)}: ${name} = ${defs[name]}, machine-profile.json ${key} = ${want}`);
      }
    }
    checked.push(file);
  }
  const core = firstExisting(CONVERTER_DIRS.map((d) => path.join(d, "js", "core.js")));
  if (core) {
    const fw = parseCoreFw(fs.readFileSync(core, "utf8"));
    for (const [name, key] of Object.entries(profile.mirrors.webCore)) {
      const want = get(profile, key);
      if (fw[name] !== want) problems.push(`core.js FW.${name} = ${fw[name]}, machine-profile.json ${key} = ${want}`);
    }
    if (fw.frameW !== profile.workArea.width || fw.frameH !== profile.workArea.height) {
      problems.push(`core.js khung máy ${fw.frameW}×${fw.frameH}, machine-profile.json ${profile.workArea.width}×${profile.workArea.height}`);
    }
    checked.push(core);
  } else problems.push("Không tìm thấy gcode-converter/js/core.js để kiểm.");
  return { problems, checked };
}

if (require.main === module) {
  const { problems, checked } = check();
  for (const f of checked) console.log("đã kiểm:", path.relative(ROOT, f));
  if (problems.length) {
    console.error("LỆCH với machine-profile.json:\n  - " + problems.join("\n  - "));
    process.exit(1);
  }
  console.log("OK: mọi bản sao hằng số khớp machine-profile.json");
}

module.exports = { check, parseDefines, parseCoreFw };
