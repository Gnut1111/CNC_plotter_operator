/* Chạy 6 ảnh trong ../Anh_test qua CHÍNH trang web (Chrome headless, DevTools Protocol).
   Ảnh JPEG được giải mã bằng trình duyệt — giống hệt khi người dùng mở ảnh.

   1) Ở thư mục cha của project (trong repo hợp nhất: gốc repo CNC_plotter_operator):
        python -m http.server 5173 --bind 127.0.0.1
   2) node test/run-browser.js
   Kết quả: test/output/<ảnh>.gcode, _app.png (giao diện), _preview.png (dựng lại từ G-code),
            _strokes.png (mỗi nét 1 màu), summary.json, summary.md */
"use strict";
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { gcodeToSvg } = require("./lib.js");
const C = require("../js/core.js");

const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const ROOT = process.env.ROOT_URL || "http://127.0.0.1:5173";
// Tên thư mục project lấy từ đĩa (repo hợp nhất: gcode-converter), không gắn cứng.
const APP_DIR = path.basename(path.resolve(__dirname, ".."));
const APP = `${ROOT}/${APP_DIR}/index.html`;
const OUT = path.join(__dirname, "output");
const IMG_DIR = path.join(__dirname, "..", "..", "Anh_test");
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const images = fs.readdirSync(IMG_DIR).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort()
    .map((f) => ({ f, q: "", tag: "" }));
  // Biến thể: logo nét rất dày / hình tô đặc → so sánh chế độ đường viền
  const logo = images.find((x) => /logo/i.test(x.f));
  if (logo) images.push({ f: logo.f, q: "&mode=contour", tag: "_contour" });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-test-"));
  const chrome = spawn(CHROME, ["--headless=new", "--disable-gpu", "--hide-scrollbars",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  const rows = [];
  try {
    let targets;
    for (let i = 0; i < 50 && !targets; i++) {
      try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); } catch { await sleep(200); }
    }
    const ws = new WebSocket(targets.find((t) => t.type === "page").webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0; const pending = new Map(); const errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
    };
    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.result?.value;
    const shot = async (file, w, h) => {
      await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(250);
      const r = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(file, Buffer.from(r.result.data, "base64"));
    };
    await send("Runtime.enable");

    for (const { f, q, tag } of images) {
      const name = f.replace(/\.[^.]+$/, "") + tag;
      errors.length = 0;
      await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1500, deviceScaleFactor: 1, mobile: false });
      await send("Page.navigate", { url: `${APP}?img=${encodeURIComponent("../Anh_test/" + f)}${q}` });
      let ready = false;
      for (let i = 0; i < 200 && !ready; i++) { await sleep(150); ready = await evalJs("document.body && document.body.dataset.ready === '1'"); }
      if (!ready) { console.log(`${f}: KHÔNG xử lý xong`, errors); continue; }
      const sum = await evalJs("PlotApp.summary()");
      const gcode = await evalJs("PlotApp.gcode()");
      fs.writeFileSync(path.join(OUT, name + ".gcode"), gcode);
      await shot(path.join(OUT, name + "_app.png"), 1600, 1500);
      // Kiểm tra độc lập bằng core.js trong Node trên chính text G-code
      const v = C.validateGcode(gcode, C.DEFAULTS);
      const title = `${name}: ${sum.strokes} net, ve ${(sum.drawLenMm / 1000).toFixed(2)} m, chay khong ${(sum.travelMm / 1000).toFixed(2)} m, ~${(sum.timeSec / 60).toFixed(1)} phut`;
      for (const [suffix, colorful] of [["_preview", false], ["_strokes", true]]) {
        fs.writeFileSync(path.join(OUT, name + suffix + ".svg"), gcodeToSvg(gcode, C.DEFAULTS, title + (colorful ? " (moi net 1 mau)" : ""), colorful));
        await send("Page.navigate", { url: `${ROOT}/${APP_DIR}/test/output/${name}${suffix}.svg` });
        await sleep(400);
        await shot(path.join(OUT, name + suffix + ".png"), 800, 840);
        fs.unlinkSync(path.join(OUT, name + suffix + ".svg"));
      }
      const row = Object.assign({ file: f + (tag ? " (đường viền)" : "") }, sum, { validNode: v.ok, jsErrors: errors.slice() });
      rows.push(row);
      console.log(JSON.stringify(row));
    }

    // Mẫu hiệu chuẩn: bấm nút trên giao diện (không có ảnh)
    {
      errors.length = 0;
      await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 1500, deviceScaleFactor: 1, mobile: false });
      await send("Page.navigate", { url: APP });
      for (let i = 0; i < 50 && !(await evalJs("!!document.getElementById('btnCalib')")); i++) await sleep(100);
      await evalJs("document.body.dataset.ready=''; document.getElementById('btnCalib').click()");
      for (let i = 0; i < 100 && !(await evalJs("document.body.dataset.ready === '1'")); i++) await sleep(100);
      const sum = await evalJs("PlotApp.summary()");
      const gcode = await evalJs("PlotApp.gcode()");
      fs.writeFileSync(path.join(OUT, "mau_hieu_chuan.gcode"), gcode);
      await shot(path.join(OUT, "mau_hieu_chuan_app.png"), 1600, 1500);
      fs.writeFileSync(path.join(OUT, "mau_hieu_chuan_preview.svg"), gcodeToSvg(gcode, C.DEFAULTS,
        `mau hieu chuan: ${sum.strokes} net, ${sum.lines} dong, ~${(sum.timeSec / 60).toFixed(1)} phut`, false));
      await send("Page.navigate", { url: `${ROOT}/${APP_DIR}/test/output/mau_hieu_chuan_preview.svg` });
      await sleep(400);
      await shot(path.join(OUT, "mau_hieu_chuan_preview.png"), 800, 840);
      fs.unlinkSync(path.join(OUT, "mau_hieu_chuan_preview.svg"));
      const ok = sum && sum.valid && C.validateGcode(gcode, C.DEFAULTS).ok && !errors.length;
      console.log(`mau_hieu_chuan: ${ok ? "OK" : "LỖI"} ${JSON.stringify(sum)}${errors.length ? " js: " + errors.join("; ") : ""}`);
      if (!ok) process.exitCode = 1;
    }
    ws.close();
  } finally {
    chrome.kill();
  }
  fs.writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(rows, null, 2));
  const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;
  const md = ["| Ảnh | Nét | Chấm | Vẽ (m) | Chạy không (m) trước→sau | Thời gian (chạy+bút+truyền) | KB | Hợp lệ |", "|---|---|---|---|---|---|---|---|"]
    .concat(rows.map((r) => `| ${r.file} | ${r.strokes} | ${r.dots} | ${(r.drawLenMm / 1000).toFixed(2)} | ` +
      `${(r.travelBeforeOptMm / 1000).toFixed(2)} → ${(r.travelMm / 1000).toFixed(2)} | ` +
      `${mmss(r.timeSec)} (${mmss(r.moveSec)} + ${mmss(r.penSec)} + ${mmss(r.commSec)}) | ${r.kB} | ${r.valid && r.validNode ? "✓" : "✗"} |`));
  fs.writeFileSync(path.join(OUT, "summary.md"), md.join("\n") + "\n");
  console.log("\n" + md.join("\n"));
  if (rows.some((r) => !r.valid || !r.validNode || r.jsErrors.length)) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
