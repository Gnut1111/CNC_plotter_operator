// tools/check-secrets.js: không file commit được nào chứa mật khẩu Wi-Fi / token MQTT thật.
const assert = require("node:assert/strict");
const test = require("node:test");
const { check, scanText } = require("../../tools/check-secrets");

test("repo không có mật khẩu/token thật ngoài secrets.h", () => {
  assert.deepEqual(check(), []);
});

test("bộ quét bắt giá trị thật ở các dạng hay gặp", () => {
  // "§" tách tên biến để chính file test này không bị bộ quét bắt; bỏ "§" trước khi quét.
  const leaks = [
    '#define WIFI_§PASS   "lab-wifi-2026"',
    '#define MQTT_§TOKEN "a8f3c9d2"',
    'const char* WIFI_§PASSWORD = "12345678";',
    '#define SOFTAP_§PASSWORD "plotter99"',
    "MQTT_§PASSWORD=s3cr3t-value",
    '{ "MACHINE_§TOKEN": "cnc-01-token" }',
    '#define WIFI_§SSID "Lab-B304"',
    '#define MQTT_§BROKER "192.168.1.10"',
    'const char* MQTT_§HOST = "broker.lab.local";',
    'const char* WIFI_§SSID = "MayVe_ESP32_khac";',
  ].map((s) => s.replace("§", ""));
  for (const line of leaks) assert.equal(scanText(line).length, 1, line);
});

test("bộ quét bỏ qua placeholder và giá trị lấy từ chỗ khác", () => {
  const ok = [
    '#define WIFI_PASS   "..."',
    '#define SOFTAP_PASSWORD "CHANGE_ME_8_TO_63_CHARS"',
    'const char* WIFI_PASSWORD = SOFTAP_PASSWORD;',
    '#define MQTT_TOKEN "<token máy>"',
    "MQTT_PASSWORD=process.env.X",
    'const char* WIFI_SSID     = "MayVe_ESP32";',   // SSID SoftAP công khai của firmware HTTP
    '#define MQTT_BROKER "CHANGE_ME_BROKER_IP"',
    'mqttHost: process.env.MQTT_HOST || "127.0.0.1",',
  ];
  for (const line of ok) assert.deepEqual(scanText(line), [], line);
});
