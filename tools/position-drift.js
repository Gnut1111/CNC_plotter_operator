#!/usr/bin/env node
// Mô phỏng FLOAT32 đúng phép tính vị trí của firmware ESP32-S3 (esp32s3_plotter.ino, khối chuyển động
// chép nguyên sang esp32s3_mqtt): processGCode → moveTo / arcInterpolate / G92.
// firmware-model.js dùng số double nên KHÔNG tái hiện được lệch làm tròn; dùng file này cho mọi câu hỏi
// về độ chính xác vị trí. Mọi thay đổi đụng tới phép tính vị trí (core 0 hay core 1) phải chạy qua đây.
//
//   node tools/position-drift.js       in bảng 5 kịch bản (2000 đoạn mỗi kịch bản)
//   server/test/position-drift.test.js kiểm các giới hạn
//
// Phép tính firmware được mô phỏng:
//   posX/posY      : long, số bước (cập nhật từng bước trong vòng Bresenham)
//   curX           = (float)posX / STEPS_PER_MM_X                (float32)
//   đích tuyệt đối : tx = px·uf ; trục vắng: tx = curX ; G91: tx = curX + px·uf
//   moveTo         : (long)(tx_mm · STEPS_PER_MM_X)  — CẮT phần lẻ, không làm tròn
//   cung G2/G3     : tâm = cur + (I, J); mỗi đoạn (long)((cx + r·cos a)·STEPS_PER_MM_X)
const f = Math.fround;
const profile = require("../machine-profile.json");

const SX = f(profile.stepsPerMm.x), SY = f(profile.stepsPerMm.y);
const parse = (s) => f(parseFloat(s)); // String.toFloat → atof (double) → float

function machine() {
  let posX = 0, posY = 0, abs = true;
  const cur = () => [f(f(posX) / SX), f(f(posY) / SY)];
  function line(L) {
    let w = L.trim().toUpperCase().split(/\s+/).filter(Boolean);
    w = w.filter((x) => {
      if (x === "G90") { abs = true; return false; }
      if (x === "G91") { abs = false; return false; }
      return x !== "G21" && x !== "G94";
    });
    if (!w.length) return;
    const L2 = w.join(" ");
    const get = (k) => { const t = w.find((x) => x[0] === k); return t ? parse(t.slice(1)) : NaN; };
    const px = get("X"), py = get("Y");
    const pi = isNaN(get("I")) ? 0 : get("I"), pj = isNaN(get("J")) ? 0 : get("J");
    const [cx0, cy0] = cur();
    const tx = isNaN(px) ? cx0 : (abs ? px : f(cx0 + px));
    const ty = isNaN(py) ? cy0 : (abs ? py : f(cy0 + py));
    const cmd = w[0].replace(/^G0(\d)$/, "G$1");
    if (cmd === "G2" || cmd === "G3") {
      const cw = cmd === "G2";
      const cx = f(cx0 + pi), cy = f(cy0 + pj), r = f(Math.sqrt(f(f(pi * pi) + f(pj * pj))));
      if (r <= 0) return;
      const a0 = f(Math.atan2(f(cy0 - cy), f(cx0 - cx))), a1 = f(Math.atan2(f(ty - cy), f(tx - cx)));
      let d = f(a1 - a0);
      if (Math.abs(d) < 1e-4) d = f(cw ? -2 * Math.PI : 2 * Math.PI);
      else { if (cw && d > 0) d = f(d - 2 * Math.PI); if (!cw && d < 0) d = f(d + 2 * Math.PI); }
      const tol = Math.min(0.1, r * 0.5), dAng = f(2 * Math.acos(f(1 - tol / r))); // ARC_TOLERANCE 0.1
      const n = Math.min(512, Math.max(4, Math.ceil(Math.abs(d) / dAng)));
      for (let s = 1; s <= n; s++) {
        const a = f(a0 + f(d * f(s / n)));
        posX = Math.trunc(f(f(cx + f(r * f(Math.cos(a)))) * SX));
        posY = Math.trunc(f(f(cy + f(r * f(Math.sin(a)))) * SY));
      }
    } else if (cmd === "G0" || cmd === "G1") {
      posX = Math.trunc(f(tx * SX));
      posY = Math.trunc(f(ty * SY));
    } else if (cmd === "G92") {
      if (!isNaN(px)) posX = Math.trunc(f(px * SX));
      if (!isNaN(py)) posY = Math.trunc(f(py * SY));
    }
    // PENUP/PENDOWN, M2...: không đổi vị trí
  }
  return { line, pos: () => [posX, posY] };
}

/** Chạy danh sách dòng, so với vị trí lý tưởng (mm) sau mỗi dòng (null = bỏ qua). */
function track(lines, ideal) {
  const m = machine();
  let maxMm = 0, maxStepsX = 0, maxStepsY = 0;
  lines.forEach((L, i) => {
    m.line(L);
    if (!ideal[i]) return;
    const [x, y] = m.pos();
    const ex = Math.abs(x - ideal[i][0] * 80), ey = Math.abs(y - ideal[i][1] * 79);
    maxStepsX = Math.max(maxStepsX, ex); maxStepsY = Math.max(maxStepsY, ey);
    maxMm = Math.max(maxMm, Math.hypot(x / 80 - ideal[i][0], y / 79 - ideal[i][1]));
  });
  const [x, y] = m.pos(), last = ideal.filter(Boolean).at(-1);
  return { finalMm: Math.hypot(x / 80 - last[0], y / 79 - last[1]), maxMm, maxStepsX, maxStepsY };
}

const r3 = (v) => Math.round(v * 1000) / 1000;

const scenarios = {
  /** A. Dạng G-code server/web sinh ra: G1 X Y tuyệt đối, đoạn ≤ 0,8 mm, dòng bút xen giữa. */
  absolute(N = 2000) {
    const L = [], I = []; let x = 50, y = 50, seed = 1;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < N; i++) {
      x = r3(Math.min(340, Math.max(5, x + (rnd() - 0.5) * 1.6)));
      y = r3(Math.min(340, Math.max(5, y + (rnd() - 0.5) * 1.6)));
      L.push(`G1 X${x} Y${y} F1800`); I.push([x, y]);
      if (i % 20 === 19) { L.push("G0 Z5", "G1 Z0 F300"); I.push([x, y], [x, y]); }
    }
    return track(L, I);
  },
  /** B. N dòng liên tiếp thiếu trục (makeLine(i) sinh dòng), dò mọi vị trí Y của vùng vẽ. Trả số bước lệch lớn nhất. */
  missingAxis(makeLine, N = 2000) {
    let worst = 0, affected = 0;
    for (let y0 = 0; y0 <= profile.workArea.height * 79; y0++) {
      const m = machine(); m.line(`G92 X0 Y${(y0 / 79).toFixed(6)}`);
      const start = m.pos()[1];
      let prev = start;
      for (let i = 1; i <= N; i++) {
        m.line(makeLine(i));
        const now = m.pos()[1];
        if (now === prev && i > 2) break; // ổn định: các dòng sau giống hệt, không lệch thêm
        prev = now;
      }
      const d = Math.abs(start - m.pos()[1]);
      if (d) affected++;
      worst = Math.max(worst, d);
    }
    return { worstSteps: worst, worstMm: worst / 79, affected };
  },
  /** C. G91 tương đối: N đoạn (dx, dy) mm. */
  relative(N = 2000, dx = 0.1, dy = 0.07) {
    const L = ["G91"], I = [null]; let x = 0, y = 0;
    for (let i = 0; i < N; i++) { L.push(`G1 X${dx} Y${dy}`); x += dx; y += dy; I.push([x, y]); }
    return track(L, I);
  },
  /** D. Chuỗi N cung G3 45°, bán kính R, I J tương đối vị trí hiện tại. */
  arcs(N = 2000, R = 1.3) {
    const L = ["G0 X100 Y100"], I = [[100, 100]]; let x = 100, y = 100, ang = 0;
    for (let i = 0; i < N; i++) {
      const cx = x + R * Math.cos(ang + Math.PI / 2), cy = y + R * Math.sin(ang + Math.PI / 2);
      const a1 = Math.atan2(y - cy, x - cx) + Math.PI / 4;
      const nx = r3(cx + R * Math.cos(a1)), ny = r3(cy + R * Math.sin(a1));
      L.push(`G3 X${nx} Y${ny} I${r3(cx - x)} J${r3(cy - y)}`); I.push([nx, ny]);
      ang += Math.PI / 4; x = nx; y = ny;
    }
    return track(L, I);
  },
};

module.exports = { machine, track, scenarios, STEPS: { x: SX, y: SY } };

if (require.main === module) {
  const mm = (v) => v.toFixed(4) + " mm";
  const a = scenarios.absolute();
  console.log(`A. 2000 đoạn G1 X Y tuyệt đối + dòng Z        cuối ${mm(a.finalMm)}, lớn nhất ${mm(a.maxMm)} (X ${a.maxStepsX.toFixed(2)} bước, Y ${a.maxStepsY.toFixed(2)} bước)`);
  const b = scenarios.missingAxis((i) => `G1 X${r3(i * 0.15)}`);
  console.log(`B. 2000 dòng "G1 X.." thiếu Y, mọi vị trí Y    lệch lớn nhất ${b.worstSteps} bước = ${mm(b.worstMm)}, ${b.affected} vị trí Y bị lệch`);
  const b2 = scenarios.missingAxis((i) => (i % 2 ? "G1 Z0 F300" : "G0 Z5"));
  console.log(`B2. 2000 dòng chỉ có Z liên tiếp               lệch lớn nhất ${b2.worstSteps} bước = ${mm(b2.worstMm)}, ${b2.affected} vị trí Y bị lệch`);
  const c = scenarios.relative();
  console.log(`C. G91: 2000 đoạn X0.1 Y0.07 tương đối         cuối ${mm(c.finalMm)}, lớn nhất ${mm(c.maxMm)}  ← TÍCH LŨY`);
  const d = scenarios.arcs();
  console.log(`D. 2000 cung G3 45° R1.3 nối nhau              cuối ${mm(d.finalMm)}, lớn nhất ${mm(d.maxMm)}`);
}
