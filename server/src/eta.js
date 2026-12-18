// Thời gian còn lại của phiên đang vẽ, tính từ chính G-code bằng mô hình firmware (cấu hình máy
// trong machine-profile.json). Tiến độ firmware báo theo byte đã chạy, không theo thời gian, nên
// không thể nội suy tuyến tính: đoạn chạy nhanh (di chuyển) và chậm (vẽ, nhấc hạ bút) khác nhau.
const fs = require("node:fs");
const { estimateGcode } = require("./firmware-model");

const SAMPLES = 40;
const curves = new Map(); // gcode_path -> { total, times[SAMPLES + 1] } (thời gian tích lũy theo % byte)

function buildCurve(gcodePath) {
  const text = fs.readFileSync(gcodePath, "utf8");
  const times = [0];
  for (let k = 1; k < SAMPLES; k++) {
    const cut = text.indexOf("\n", Math.floor((text.length * k) / SAMPLES));
    times.push(cut < 0 ? Infinity : estimateGcode(text.slice(0, cut + 1)).seconds);
  }
  const total = estimateGcode(text).seconds;
  times.push(total);
  for (let k = 1; k <= SAMPLES; k++) times[k] = Math.min(total, Math.max(times[k - 1], times[k]));
  return { total, times };
}

function curveFor(gcodePath) {
  let curve = curves.get(gcodePath);
  if (!curve) {
    curve = buildCurve(gcodePath);
    if (curves.size >= 32) curves.delete(curves.keys().next().value);
    curves.set(gcodePath, curve);
  }
  return curve;
}

/** Số giây còn lại ứng với tiến độ (0–100, theo byte). */
function remainingSeconds(gcodePath, progress) {
  const { total, times } = curveFor(gcodePath);
  const x = Math.min(SAMPLES, Math.max(0, (Number(progress) || 0) / 100 * SAMPLES));
  const i = Math.min(SAMPLES - 1, Math.floor(x));
  const done = times[i] + (times[i + 1] - times[i]) * (x - i);
  return Math.max(0, Math.round(total - done));
}

/** Gắn remaining_seconds cho phiên, bỏ đường dẫn nội bộ. */
function withEta(job) {
  if (!job) return job;
  const { _gcode_path: gcodePath, ...rest } = job;
  let remaining = null;
  if (gcodePath && ["DRAWING", "PAUSED"].includes(rest.status)) {
    try { remaining = remainingSeconds(gcodePath, rest.progress); } catch { /* thiếu file: dùng ước lượng tuyến tính ở client */ }
  }
  return { ...rest, remaining_seconds: remaining };
}

module.exports = { withEta, remainingSeconds };
