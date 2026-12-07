#!/usr/bin/env node
// Chặn việc lỡ ghi mật khẩu Wi-Fi / token MQTT thật vào file được commit.
// Chỉ secrets.h (nằm trong .gitignore) được chứa giá trị thật; mọi file khác chỉ được dùng placeholder.
//   node tools/check-secrets.js        (exit 1 nếu phát hiện)
// Quét file đã track + file mới chưa bị .gitignore (tức file sắp commit được). Không có git thì duyệt thư mục.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const NAMES = [
  "WIFI_PASSWORD", "WIFI_PASS", "SOFTAP_PASSWORD", "MQTT_TOKEN", "MQTT_PASSWORD", "MQTT_PASS", "MACHINE_TOKEN",
  // Không phải mật khẩu nhưng lộ hạ tầng phòng lab: SSID mạng thật và địa chỉ broker chỉ nằm trong secrets.h.
  "WIFI_SSID", "MQTT_BROKER", "MQTT_HOST",
];
// Giá trị công khai được phép: SSID SoftAP mà máy tự phát (firmware HTTP đã kiểm chứng và bản legacy),
// địa chỉ loopback dùng trong test. Firmware MQTT không được có SSID/broker nào ngoài secrets.h.
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const PUBLIC_VALUES = { WIFI_SSID: new Set(["MayVe_ESP32", "May_Ve_ESP32"]), MQTT_HOST: LOOPBACK, MQTT_BROKER: LOOPBACK };
// Placeholder hợp lệ: "", "...", "CHANGE_ME…", "<…>"
const PLACEHOLDER = /^(|\.\.\.|CHANGE_ME[\w-]*|<[^>]*>)$/i;
// #define NAME "x"  |  NAME = "x"  |  NAME: "x"  |  "NAME": "x"  |  NAME=x (dòng .env)
const PATTERN = new RegExp(
  String.raw`(?:#define\s+|\b)"?(${NAMES.join("|")})"?\s*(?:=|:|\s)\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'#;,]+)\s*$)`,
  "gm",
);
const SKIP_DIRS = new Set([".git", "node_modules", "data", ".pio"]);
const TEXT = /\.(c|cc|cpp|h|hpp|ino|js|mjs|cjs|ts|json|md|txt|ya?ml|env|ini|cfg|conf|sh|ps1|py|html)$|^\.env/i;

function listFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  } catch {
    const files = [];
    (function walk(dir) {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = path.posix.join(dir, e.name);
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(rel); } else files.push(rel);
      }
    })("");
    return files;
  }
}

function scanText(text) {
  const hits = [];
  for (const m of text.matchAll(PATTERN)) {
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    // Gán từ macro/biến khác (vd WIFI_PASSWORD = SOFTAP_PASSWORD) không phải giá trị thật.
    if (m[4] !== undefined && /^[A-Z_][A-Z0-9_]*$/.test(value)) continue;
    if (m[4] !== undefined && /^(process\.env|args\.|\$\{)/.test(value)) continue;
    if (PLACEHOLDER.test(value)) continue;
    if (PUBLIC_VALUES[m[1]]?.has(value)) continue;
    const line = text.slice(0, m.index).split("\n").length;
    hits.push({ name: m[1], line });
  }
  return hits;
}

function check() {
  const problems = [];
  for (const rel of listFiles()) {
    const base = path.posix.basename(rel.replace(/\\/g, "/"));
    if (base === "secrets.h" || !TEXT.test(base) || rel.split(/[\\/]/).some((p) => SKIP_DIRS.has(p))) continue;
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    for (const h of scanText(fs.readFileSync(full, "utf8"))) {
      problems.push(`${rel}:${h.line}: ${h.name} có giá trị không phải placeholder (chuyển vào secrets.h)`);
    }
  }
  return problems;
}

if (require.main === module) {
  const problems = check();
  if (problems.length) {
    console.error("PHÁT HIỆN BÍ MẬT TRONG FILE COMMIT ĐƯỢC:\n  - " + problems.join("\n  - "));
    process.exit(1);
  }
  console.log("OK: không có mật khẩu/token thật ngoài secrets.h");
}

module.exports = { check, scanText };
